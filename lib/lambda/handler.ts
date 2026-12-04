/**
 * Multi-action Lambda for the 3D model host.
 *
 * One function serves two invocation paths, dispatched by event shape:
 *
 *  - HTTP API -> router, with three auth models enforced upstream by API
 *    Gateway and mirrored here:
 *      publish                        AWS_IAM (SigV4) — automation
 *      list / edit / delete / feedback Cognito JWT + admin allowlist re-check
 *      browse                         Cognito JWT + either allowlist (read-only)
 *      comment                        public (throttled route + caps below)
 *  - S3 `OBJECT_CREATED` (staging bucket, prefix `uploads/`) -> processor:
 *    validate the GLB, copy it to its immutable revision path, flip the
 *    revision to `ready`, regenerate the project manifest, and always write
 *    `status/<slug>/<rev>.json` for the publishing CLI to poll.
 *
 * Storage layout (all JSON read-modify-writes use S3 conditional writes for
 * optimistic concurrency, so correctness needs no reserved concurrency):
 *
 *   metadata bucket   metadata.json                  private index (source of truth)
 *   assets bucket     <slug>/<rev>/model.glb         immutable model
 *                     projects/<slug>.json           public manifest (viewer)
 *                     comments/<slug>/<rev>.json     public feedback thread
 *                     status/<slug>/<rev>.json       publish progress
 *
 * The pure helpers carry the interesting logic and are exported for unit tests
 * without any AWS mocking.
 */
import {
  S3Client,
  GetObjectCommand,
  PutObjectCommand,
  CopyObjectCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  ListObjectsV2Command,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import {
  CloudFrontClient,
  CreateInvalidationCommand,
} from '@aws-sdk/client-cloudfront';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const UPLOAD_PREFIX = 'uploads/';
export const PROJECTS_PREFIX = 'projects/';
export const COMMENTS_PREFIX = 'comments/';
export const STATUS_PREFIX = 'status/';

export const MODEL_FILENAME = 'model.glb';

/**
 * Slugs are the first path segment of every share URL, so they must not collide
 * with a CloudFront behavior or a top-level key prefix.
 */
export const RESERVED_SLUGS = [
  'admin',
  'api',
  'app',
  'browse',
  'comments',
  'favicon.ico',
  'feedback',
  'index.html',
  'login',
  'logout',
  'projects',
  'publish',
  'robots.txt',
  'status',
  'upload',
  'viewer',
];

/** Lowercase, hyphen-separated, 1–64 chars, no leading/trailing hyphen. */
export const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

/** A sha256 digest as lowercase hex, which is how a publisher declares one. */
export const CONTENT_HASH_RE = /^[0-9a-f]{64}$/;

/**
 * A git object id: sha1 today, sha256 in a repository that opted into it. Both
 * are accepted so the contract does not have to change when a producer migrates.
 */
export const GIT_OID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * Version of the source-provenance contract (README, "Recording where a model
 * came from"). It is the discriminator that makes `asset.extras.source` in a .glb
 * safely ours: extras carrying anything else belong to some other tool and are
 * ignored rather than guessed at.
 */
export const SOURCE_SCHEMA = '3d-feedback/source@1';

/**
 * Clone URLs a reader could actually use. This is an allowlist rather than a
 * denylist because the value lands in a public manifest and is rendered on a
 * public page — see the note in normalizeSource about why it is never an href.
 */
const CLONE_URL_RE = /^(?:https?:\/\/|ssh:\/\/|git:\/\/|codecommit::|[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:)\S/;

/**
 * Ceiling on the uploaded model. A presigned PUT has no size limit of its own,
 * so the processor re-checks the object size from the S3 event. iOS Safari is
 * the real constraint at view time — a model near this cap will struggle there.
 */
export const MAX_MODEL_BYTES = 100 * 1024 * 1024; // 100 MB

export const MAX_TITLE_LEN = 120;
export const MAX_NOTES_LEN = 2000;
/**
 * Caps on the source-provenance strings. Every one of them reaches the public
 * manifest and a public page, so each is capped individually rather than trusting
 * a producer to be reasonable; the sum is the ~1.6 KB a revision can add.
 */
export const MAX_SOURCE_REPO_LEN = 100;
export const MAX_SOURCE_URL_LEN = 400;
export const MAX_SOURCE_REF_LEN = 200;
export const MAX_SOURCE_PATH_LEN = 200;
export const MAX_SOURCE_BUILD_LEN = 200;
export const MAX_SOURCE_RECREATE_LEN = 600;
export const MAX_COMMENT_NAME_LEN = 60;
export const MAX_COMMENT_TEXT_LEN = 4000;
/** Per-revision thread cap; the endpoint is public, so it needs a ceiling. */
export const MAX_COMMENTS_PER_REVISION = 200;
/** Hard ceiling on the admin feedback roll-up, whatever a page asks for. */
export const MAX_FEEDBACK_ITEMS = 200;

/**
 * Page sizes for the two admin listings. Both grow with everything ever
 * published, so neither returns the whole set: `/admin` asks for a page and a
 * total, and offers to fetch the next one.
 *
 * `revisionLimit` is separate because a project accumulates revisions
 * independently of how many projects exist, and each revision can carry ~1.6 KB
 * of source provenance. MAX_REVISION_LIMIT is what "Show all revisions" asks
 * for: high enough to be every revision in practice, not unbounded.
 */
export const DEFAULT_LIST_LIMIT = 20;
export const MAX_LIST_LIMIT = 100;
export const DEFAULT_REVISION_LIMIT = 10;
export const MAX_REVISION_LIMIT = 500;
export const DEFAULT_FEEDBACK_LIMIT = 25;
export const MAX_FEEDBACK_LIMIT = 100;

const IMMUTABLE_CACHE = 'public, max-age=31536000, immutable';
const LIVE_CACHE = 'public, max-age=5';
const NO_CACHE = 'no-cache';

// ---------------------------------------------------------------------------
// Lazily-constructed AWS clients (region from the Lambda runtime env)
// ---------------------------------------------------------------------------

let _s3: S3Client | undefined;
let _cf: CloudFrontClient | undefined;
const s3 = (): S3Client => (_s3 ??= new S3Client({}));
const cloudfront = (): CloudFrontClient => (_cf ??= new CloudFrontClient({}));

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type RevisionStatus = 'processing' | 'ready' | 'error';

/**
 * Where a revision's model came from, so a reviewer can obtain the source and
 * rebuild it. Every field is optional; a revision with none is normal (nothing
 * published before this existed carries any, and a FreeCAD export carries none).
 *
 * It normally travels *inside* the .glb, in `asset.extras.source`, and the publish
 * client forwards it from there — see the contract in README, "Recording where a
 * model came from", and normalizeSource below for what survives validation.
 */
export interface SourceProvenance {
  /** Contract version; always SOURCE_SCHEMA once normalized. */
  schema: string;
  /** Repository identity — a short name like `3d-models`, not a URL. */
  repo?: string;
  /** Where to get it, when a usable URL exists. */
  cloneUrl?: string;
  /** The exact commit, as a git object id. */
  commit?: string;
  /** Branch or tag it was built from. Not a substitute for `commit`. */
  ref?: string;
  /** The working tree had uncommitted changes; omitted when it did not. */
  dirty?: boolean;
  /** git tree oid of what was actually built — the hash that stands in for a diff. */
  tree?: string;
  /** The model's directory within the repository. */
  path?: string;
  /** The command that rebuilds it. */
  build?: string;
  /** The one line a reviewer reads. Displayed only; nothing here executes it. */
  recreate?: string;
}

export interface RevisionEntry {
  rev: number;
  status: RevisionStatus;
  notes: string | null;
  filename: string | null;
  reservedAt: string;
  publishedAt?: string;
  bytes?: number;
  commentCount?: number;
  error?: string;
  /** sha256 the publisher declared for the model; see normalizeContentHash. */
  contentHash?: string | null;
  /** Where the model was built from; see normalizeSource. */
  source?: SourceProvenance | null;
}

export interface ProjectEntry {
  slug: string;
  title: string | null;
  createdAt: string;
  /** Monotonic; a deleted revision number is burned, never reused. */
  nextRev: number;
  latest: number | null;
  revisions: Record<string, RevisionEntry>;
}

export interface Metadata {
  projects: Record<string, ProjectEntry>;
}

export interface Comment {
  name: string;
  text: string;
  at: string;
}

/** Public, per-project manifest the viewer reads. */
export interface Manifest {
  slug: string;
  title: string | null;
  latest: number | null;
  revisions: Array<{
    rev: number;
    publishedAt: string | null;
    notes: string | null;
    bytes: number | null;
    commentCount: number;
    /** Present only when the revision recorded one; see buildManifest. */
    source?: SourceProvenance;
  }>;
}

// ---------------------------------------------------------------------------
// Pure helpers (exported for unit tests)
// ---------------------------------------------------------------------------

/**
 * Thrown by the validators below for anything the caller can fix. The router
 * answers these with a 400 and the message verbatim; every other failure is a
 * 500 with the detail kept in the log, so an internal misconfiguration is never
 * reported as the caller's mistake.
 */
export class BadRequest extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BadRequest';
  }
}

export function isReservedSlug(slug: string): boolean {
  return RESERVED_SLUGS.includes(slug);
}

/**
 * Normalize and validate a project slug. Throws a message meant for the caller.
 */
export function normalizeSlug(input: unknown): string {
  const slug = String(input ?? '').trim().toLowerCase();
  if (!slug) throw new BadRequest('project is required');
  if (!SLUG_RE.test(slug)) {
    throw new BadRequest(
      'project must be 1–64 chars of lowercase letters, digits and hyphens ' +
        '(no leading or trailing hyphen)',
    );
  }
  if (isReservedSlug(slug)) throw new BadRequest(`project "${slug}" is reserved`);
  return slug;
}

/**
 * Validate the sha256 a publisher declares for the model it is about to upload.
 *
 * This is an **idempotency key, not an integrity check**. The publisher hashes
 * the exact bytes it then PUTs, and TLS plus S3's own checksums already cover the
 * transfer, so nothing here re-reads the model to confirm the digest — that would
 * mean pulling up to 100 MB back through this function for protection the
 * transport already gives. What it buys is `findDuplicateRevision`: a retried
 * publish is recognised instead of burning a revision number.
 */
export function normalizeContentHash(input: unknown): string | null {
  if (input === undefined || input === null) return null;
  const hash = String(input).trim().toLowerCase();
  if (!hash) return null;
  if (!CONTENT_HASH_RE.test(hash)) {
    throw new BadRequest('contentHash must be a sha256 digest as 64 hexadecimal characters');
  }
  return hash;
}

/**
 * `{ key: value }` when there is a value, `{}` when there is not — so a field with
 * nothing in it is absent from the record rather than present as null. Spread.
 */
function maybe<K extends string, V>(key: K, value: V | null | undefined): Record<K, V> | object {
  return value === undefined || value === null ? {} : ({ [key]: value } as Record<K, V>);
}

/** A git object id, or null. Throws with the field's name so the fix is obvious. */
function optionalGitOid(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  const oid = String(value).trim().toLowerCase();
  if (!oid) return undefined;
  if (!GIT_OID_RE.test(oid)) {
    throw new BadRequest(
      `source.${field} must be a git object id — 40 (sha1) or 64 (sha256) hexadecimal characters`,
    );
  }
  return oid;
}

/**
 * Validate the provenance a publisher declares for the model: which repository,
 * which commit, where in it, and how to rebuild it.
 *
 * Wholly optional, and unknown keys are dropped rather than rejected, so a
 * producer can start sending a field this deployment predates without breaking.
 * What is *not* tolerated is a malformed value that would be rendered as if it
 * were a fact: a commit id that is not one, a path that escapes the repository, a
 * clone URL with a scheme nobody could clone from.
 *
 * Two properties this deliberately does not have:
 *
 *  - **It does not verify anything.** Nothing here can check that the commit
 *    exists or that it produced these bytes. The protection is upstream: the
 *    provenance normally travels inside the .glb, so it is a function of the exact
 *    bytes being published rather than an independent claim about them.
 *  - **It never stores a diff.** Uncommitted work is a `dirty` flag plus a `tree`
 *    hash, because this lands in a public, unbounded-by-nothing manifest.
 *
 * Every string goes through sanitizeText and a MAX_SOURCE_* cap: this reaches a
 * public page, so it is untrusted input even though only an IAM-authorized caller
 * can send it. `cloneUrl` gets a scheme allowlist on top — the viewer renders it as
 * text and never as a link, and the allowlist means that stays true by construction
 * rather than by everyone downstream remembering.
 */
export function normalizeSource(input: unknown): SourceProvenance | null {
  if (input === undefined || input === null) return null;
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new BadRequest('source must be an object');
  }
  const raw = input as Record<string, unknown>;

  // A schema is required inside a .glb (the client checks it there, where a
  // mismatch means the extras are somebody else's); on the wire it is optional,
  // because a human passing --source-commit will not be typing one.
  if (raw.schema !== undefined && raw.schema !== null && String(raw.schema).trim()) {
    if (String(raw.schema).trim() !== SOURCE_SCHEMA) {
      throw new BadRequest(
        `source.schema must be "${SOURCE_SCHEMA}"; this deployment does not understand ` +
          `"${sanitizeText(raw.schema, 60)}"`,
      );
    }
  }

  const path = optionalText(raw.path, MAX_SOURCE_PATH_LEN);
  if (path !== null) {
    if (path.startsWith('/') || path.includes('\\') || path.split('/').includes('..')) {
      throw new BadRequest(
        'source.path must be a repository-relative POSIX path: no leading slash, no ".." ' +
          'segment, no backslash',
      );
    }
  }

  const cloneUrl = optionalText(raw.cloneUrl, MAX_SOURCE_URL_LEN);
  // Whitespace is checked separately from the scheme: sanitizeText trims the ends
  // but keeps the middle, and a URL with a space in it is not one.
  if (cloneUrl !== null && (/\s/.test(cloneUrl) || !CLONE_URL_RE.test(cloneUrl))) {
    throw new BadRequest(
      'source.cloneUrl must be a clone URL — https://, http://, ssh://, git://, codecommit:: ' +
        'or user@host:path — with no whitespace',
    );
  }

  // Only the fields that have a value are written, so an absent one is absent from
  // the manifest rather than present as null.
  const source: SourceProvenance = {
    schema: SOURCE_SCHEMA,
    ...maybe('repo', optionalText(raw.repo, MAX_SOURCE_REPO_LEN)),
    ...maybe('cloneUrl', cloneUrl),
    ...maybe('commit', optionalGitOid(raw.commit, 'commit')),
    ...maybe('ref', optionalText(raw.ref, MAX_SOURCE_REF_LEN)),
    ...maybe('tree', optionalGitOid(raw.tree, 'tree')),
    ...maybe('path', path),
    ...maybe('build', optionalText(raw.build, MAX_SOURCE_BUILD_LEN)),
    ...maybe('recreate', optionalText(raw.recreate, MAX_SOURCE_RECREATE_LEN)),
    // `dirty` is recorded only when true: a false on every clean build is noise, and
    // its absence already means "not known to have been dirty".
    ...(raw.dirty === true || raw.dirty === 'true' ? { dirty: true } : {}),
  };

  // A schema and nothing else describes nothing, so it is the same as no source at
  // all — which keeps `source: {}` from putting an empty object in every manifest.
  return Object.keys(source).length > 1 ? source : null;
}

/** Parse a revision number: a positive integer, however it arrived. */
export function parseRevision(input: unknown): number {
  const n = typeof input === 'number' ? input : Number(String(input ?? '').trim());
  if (!Number.isInteger(n) || n < 1 || n > 1e9) {
    throw new BadRequest('revision must be a positive integer');
  }
  return n;
}

/**
 * Detect a binary glTF container: magic "glTF" plus a little-endian version 2.
 * A `.gltf` JSON file or a zip fails here by design — the viewer loads a single
 * self-contained .glb.
 */
export function looksLikeGlb(head: Uint8Array): boolean {
  if (!head || head.length < 12) return false;
  if (head[0] !== 0x67 || head[1] !== 0x6c || head[2] !== 0x54 || head[3] !== 0x46) {
    return false; // 'glTF'
  }
  const version = head[4] | (head[5] << 8) | (head[6] << 16) | (head[7] << 24);
  return version === 2;
}

/**
 * Collapse anything that would confuse a JSON blob or a text renderer: strip
 * control characters (keeping newline and tab), normalize newlines, trim, cap.
 */
export function sanitizeText(value: unknown, maxLen: number): string {
  return String(value ?? '')
    .replace(/\r\n?/g, '\n')
    // Strip control characters other than newline and tab, plus DEL.
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .trim()
    .slice(0, maxLen);
}

/** Optional free-text field: empty string becomes null. */
export function optionalText(value: unknown, maxLen: number): string | null {
  if (value === undefined || value === null) return null;
  const text = sanitizeText(value, maxLen);
  return text.length ? text : null;
}

/** Keep only a basename, for display in the admin UI. */
export function sanitizeFilename(name: unknown): string {
  const base = String(name ?? 'model.glb').split(/[\\/]/).pop() ?? 'model.glb';
  const cleaned = base.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '');
  return cleaned.length ? cleaned.slice(0, 120) : 'model.glb';
}

export function emptyMetadata(): Metadata {
  return { projects: {} };
}

export function newProject(slug: string, now: string): ProjectEntry {
  return { slug, title: null, createdAt: now, nextRev: 1, latest: null, revisions: {} };
}

/** Highest revision that finished processing, or null when none has. */
export function computeLatest(project: ProjectEntry): number | null {
  let latest: number | null = null;
  for (const entry of Object.values(project.revisions)) {
    if (entry.status === 'ready' && (latest === null || entry.rev > latest)) {
      latest = entry.rev;
    }
  }
  return latest;
}

/**
 * Reserve the next revision number for a project, creating the project on first
 * publish. Mutates `meta` in place and returns the reserved revision.
 *
 * Numbers are handed out monotonically from `nextRev` and never reused, even if
 * the revision later fails or is deleted: share links and the immutable model
 * cache both key off the number, so recycling one would resurrect stale content.
 */
export function reserveRevision(
  meta: Metadata,
  slug: string,
  opts: {
    title?: string | null;
    notes?: string | null;
    filename?: string | null;
    contentHash?: string | null;
    source?: SourceProvenance | null;
    now: string;
  },
): number {
  const project = (meta.projects[slug] ??= newProject(slug, opts.now));
  if (opts.title) project.title = opts.title;
  const rev = project.nextRev;
  project.nextRev = rev + 1;
  project.revisions[String(rev)] = {
    rev,
    status: 'processing',
    notes: opts.notes ?? null,
    filename: opts.filename ?? null,
    reservedAt: opts.now,
    contentHash: opts.contentHash ?? null,
    source: opts.source ?? null,
  };
  return rev;
}

/**
 * The revision that a publish of these exact bytes would duplicate, or null.
 *
 * Only the latest ready revision counts. The case worth collapsing is a retry
 * after a timeout or a lost response, which re-uploads what just landed; matching
 * against every revision instead would silently swallow a deliberate revert to
 * older geometry, which is a real new revision and deserves its own number.
 *
 * Entries published before contentHash existed carry none, so they never match.
 */
export function findDuplicateRevision(
  project: ProjectEntry,
  contentHash: string | null,
): RevisionEntry | null {
  if (!contentHash) return null;
  const latest = computeLatest(project);
  if (latest === null) return null;
  const entry = project.revisions[String(latest)];
  return entry?.contentHash === contentHash ? entry : null;
}

export type ResumeCheck =
  | { ok: true; entry: RevisionEntry }
  | { ok: false; status: 404 | 409; error: string };

/**
 * Whether an already-reserved revision can be handed a fresh upload URL.
 *
 * This is the way out of a publish that reserved a number and then failed: the
 * upload died, the processor rejected the file, or the client stopped waiting.
 * Without it the only recovery is another publish, which burns another number.
 *
 * A `ready` revision is refused. Its model is served with a one-year immutable
 * Cache-Control, so replacing the bytes under a URL that has already been shared
 * would leave the CDN and every browser holding the old ones indefinitely.
 */
export function revisionForResume(project: ProjectEntry, rev: number): ResumeCheck {
  const entry = project.revisions[String(rev)];
  if (!entry) {
    return {
      ok: false,
      status: 404,
      error: `Revision ${rev} of "${project.slug}" was never reserved`,
    };
  }
  if (entry.status === 'ready') {
    return {
      ok: false,
      status: 409,
      error:
        `Revision ${rev} of "${project.slug}" is already published. A revision's model is ` +
        'immutable and cached for a year, so publish a new revision instead of replacing it.',
    };
  }
  return { ok: true, entry };
}

/** One revision as everyone without admin rights sees it — see publicRevision. */
export type PublicRevision = Manifest['revisions'][number];

/**
 * The single projection of a revision down to what a non-admin may see.
 *
 * It is *what is missing* that matters: `status`, `error`, `filename` and
 * `contentHash` all stay in the private index. Two callers rely on this — the
 * public manifest the viewer fetches, and the read-only `/browse` listing — and
 * they share this function rather than each writing the field list out, because
 * two projections of the same record drift and the drift is a disclosure.
 *
 * `source` is spread in only when the revision has one, rather than emitted as
 * `null`. Every revision published before provenance existed carries none, and the
 * manifest is fetched on every share-page load — so an absent source produces
 * byte-identical output to before, and "backward compatible" is literal rather
 * than nominal.
 */
export function publicRevision(r: RevisionEntry): PublicRevision {
  return {
    rev: r.rev,
    publishedAt: r.publishedAt ?? null,
    notes: r.notes ?? null,
    bytes: r.bytes ?? null,
    commentCount: r.commentCount ?? 0,
    ...(r.source ? { source: r.source } : {}),
  };
}

/** Project the private index down to what the viewer is allowed to see. */
export function buildManifest(project: ProjectEntry): Manifest {
  const revisions = Object.values(project.revisions)
    .filter((r) => r.status === 'ready')
    .sort((a, b) => a.rev - b.rev)
    .map(publicRevision);
  return {
    slug: project.slug,
    title: project.title,
    latest: computeLatest(project),
    revisions,
  };
}

// ---------------------------------------------------------------------------
// Paging the two admin listings
// ---------------------------------------------------------------------------

/** One project as `/admin` renders it: a window over its revisions. */
export interface ProjectPageEntry {
  slug: string;
  title: string | null;
  createdAt: string;
  latest: number | null;
  /** Newest first, at most the requested `revisionLimit`. */
  revisions: RevisionEntry[];
  /** How many the project actually has, so the UI can offer the rest. */
  revisionCount: number;
}

/**
 * One project as `/browse` renders it: the admin page's card, with the private
 * fields projected away and nothing but published revisions in it.
 */
export interface CatalogPageEntry {
  slug: string;
  title: string | null;
  latest: number | null;
  /** Newest first, at most the requested `revisionLimit`, all of them `ready`. */
  revisions: PublicRevision[];
  /** How many *published* revisions the project has, so the UI can offer the rest. */
  revisionCount: number;
}

/** A revision with feedback on it — what the roll-up pages over. */
export interface FeedbackTarget {
  slug: string;
  rev: number;
  title: string | null;
  /** When the revision landed; the roll-up is ordered by this. */
  at: string;
}

/** A non-negative integer, or throw naming the field that was wrong. */
function nonNegativeInt(value: unknown, field: string): number {
  const n = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isInteger(n) || n < 0) {
    throw new BadRequest(`${field} must be a non-negative integer`);
  }
  return n;
}

/**
 * The page window a listing was asked for.
 *
 * `limit` is clamped down to `max` rather than rejected — a caller asking for
 * more than the ceiling gets the ceiling, which is the useful answer. A value
 * that is not a count at all (negative, fractional, "20; DROP") is a mistake in
 * the caller and is rejected, the same way parseRevision rejects one.
 */
export function parsePage(
  body: any,
  opts: { limit: number; max: number },
): { limit: number; offset: number } {
  const rawLimit = body?.limit;
  const rawOffset = body?.offset;
  const limit =
    rawLimit === undefined || rawLimit === null
      ? opts.limit
      : Math.min(Math.max(nonNegativeInt(rawLimit, 'limit'), 1), opts.max);
  const offset =
    rawOffset === undefined || rawOffset === null ? 0 : nonNegativeInt(rawOffset, 'offset');
  return { limit, offset };
}

/**
 * One page of projects for the admin list, newest activity first, each with at
 * most `revisionLimit` of its newest revisions.
 *
 * The ordering is computed over every project rather than pushed into storage:
 * metadata.json is a single object that is read whole no matter what, so sorting
 * the full set costs nothing extra. What paging buys is a bounded *response* and
 * a bounded DOM — that is the thing that was growing without limit, not the read.
 */
export function pageOfProjects(
  meta: Metadata,
  opts: { limit: number; offset: number; revisionLimit: number },
): { projects: ProjectPageEntry[]; total: number } {
  const ordered = Object.values(meta.projects ?? {})
    .map((p) => {
      const revisions = Object.values(p.revisions).sort((a, b) => b.rev - a.rev);
      return { project: p, revisions };
    })
    .sort((a, b) => {
      const aAt = a.revisions[0]?.publishedAt ?? a.project.createdAt;
      const bAt = b.revisions[0]?.publishedAt ?? b.project.createdAt;
      return bAt.localeCompare(aAt);
    });

  const projects = ordered
    .slice(opts.offset, opts.offset + opts.limit)
    .map(({ project, revisions }) => ({
      slug: project.slug,
      title: project.title,
      createdAt: project.createdAt,
      latest: computeLatest(project),
      revisions: revisions.slice(0, opts.revisionLimit),
      revisionCount: revisions.length,
    }));

  return { projects, total: ordered.length };
}

/**
 * One page of the read-only catalog: every project that has something published,
 * newest activity first.
 *
 * Deliberately *not* `pageOfProjects` with a filter bolted on afterwards. Three
 * things differ, and each of them would be wrong that way round:
 *
 *  - **A project with nothing published is not in the catalog at all.** One whose
 *    only publish failed has no page a reader could open, so listing it would
 *    offer a dead card — and leak that a publish was attempted and failed.
 *  - **`total` and the window are computed over the filtered set**, so paging is
 *    consistent: filtering *after* slicing would return short pages and a total
 *    that never matches what arrives.
 *  - **`revisionCount` counts published revisions only**, so "Show all 7" shows
 *    seven.
 *
 * Every revision goes through `publicRevision`, so nothing private can reach a
 * reader even if this function is later asked for a different window.
 */
export function pageOfCatalog(
  meta: Metadata,
  opts: { limit: number; offset: number; revisionLimit: number },
): { projects: CatalogPageEntry[]; total: number } {
  const ordered = Object.values(meta.projects ?? {})
    .map((project) => ({
      project,
      // Newest first, and `ready` only — which is also what makes revisions[0]
      // below the newest *published* revision rather than a failed reservation.
      revisions: Object.values(project.revisions)
        .filter((r) => r.status === 'ready')
        .sort((a, b) => b.rev - a.rev),
    }))
    .filter(({ revisions }) => revisions.length > 0)
    .sort((a, b) => {
      const aAt = a.revisions[0].publishedAt ?? a.project.createdAt;
      const bAt = b.revisions[0].publishedAt ?? b.project.createdAt;
      return bAt.localeCompare(aAt) || a.project.slug.localeCompare(b.project.slug);
    });

  const projects = ordered
    .slice(opts.offset, opts.offset + opts.limit)
    .map(({ project, revisions }) => ({
      slug: project.slug,
      title: project.title,
      latest: computeLatest(project),
      revisions: revisions.slice(0, opts.revisionLimit).map(publicRevision),
      revisionCount: revisions.length,
    }));

  return { projects, total: ordered.length };
}

/**
 * Every revision that has feedback on it, newest revision first.
 *
 * This is the unit the roll-up pages over, and it comes straight out of the
 * private index — so a page can be sliced *before* any comment thread is read.
 * The alternative, ordering the comments themselves, would mean reading every
 * thread on every load to find out which ones were recent: one S3 GET per
 * commented revision, growing with everything ever published.
 */
export function feedbackTargets(meta: Metadata): FeedbackTarget[] {
  const targets: FeedbackTarget[] = [];
  for (const project of Object.values(meta.projects ?? {})) {
    for (const entry of Object.values(project.revisions)) {
      if ((entry.commentCount ?? 0) > 0) {
        targets.push({
          slug: project.slug,
          rev: entry.rev,
          title: project.title,
          at: entry.publishedAt ?? entry.reservedAt,
        });
      }
    }
  }
  // Ties broken by revision number so the order is total, not merely sorted:
  // two revisions of one project can share a publishedAt to the millisecond.
  return targets.sort(
    (a, b) => b.at.localeCompare(a.at) || b.rev - a.rev || a.slug.localeCompare(b.slug),
  );
}

export function modelKey(slug: string, rev: number): string {
  return `${slug}/${rev}/${MODEL_FILENAME}`;
}
export function uploadKey(slug: string, rev: number): string {
  return `${UPLOAD_PREFIX}${slug}/${rev}/${MODEL_FILENAME}`;
}
export function manifestKey(slug: string): string {
  return `${PROJECTS_PREFIX}${slug}.json`;
}
export function commentsKey(slug: string, rev: number): string {
  return `${COMMENTS_PREFIX}${slug}/${rev}.json`;
}
export function statusKey(slug: string, rev: number): string {
  return `${STATUS_PREFIX}${slug}/${rev}.json`;
}

/** Pull the slug and revision back out of an upload key; null when malformed. */
export function parseUploadKey(key: string): { slug: string; rev: number } | null {
  const decoded = decodeURIComponent(String(key).replace(/\+/g, ' '));
  if (!decoded.startsWith(UPLOAD_PREFIX)) return null;
  const parts = decoded.slice(UPLOAD_PREFIX.length).split('/');
  if (parts.length < 2) return null;
  const [slug, rev] = parts;
  if (!SLUG_RE.test(slug) || isReservedSlug(slug)) return null;
  if (!/^[0-9]+$/.test(rev)) return null;
  const n = Number(rev);
  if (!Number.isInteger(n) || n < 1) return null;
  return { slug, rev: n };
}

/** Validate and clean an incoming comment. Throws a caller-facing message. */
export function validateComment(body: any): { name: string; text: string } {
  const text = sanitizeText(body?.text ?? body?.comment, MAX_COMMENT_TEXT_LEN);
  if (!text) throw new BadRequest('comment text is required');
  const name = sanitizeText(body?.name, MAX_COMMENT_NAME_LEN) || 'Anonymous';
  return { name, text };
}

export function isPreconditionError(err: any): boolean {
  const code = err?.name ?? err?.Code;
  const status = err?.$metadata?.httpStatusCode;
  return (
    code === 'PreconditionFailed' ||
    code === 'ConditionalRequestConflict' ||
    status === 412 ||
    status === 409
  );
}

export function isNotFoundError(err: any): boolean {
  const code = err?.name ?? err?.Code;
  return (
    code === 'NoSuchKey' ||
    code === 'NotFound' ||
    code === 'AccessDenied' ||
    err?.$metadata?.httpStatusCode === 404
  );
}

// ---------------------------------------------------------------------------
// Env / S3 plumbing
// ---------------------------------------------------------------------------

function env(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required env var ${name}`);
  return v;
}

function emailList(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
}

/** Who may edit, delete and read the feedback roll-up. */
function allowlist(): string[] {
  return emailList(process.env.ALLOWED_EMAILS);
}

/** Who may read the published catalog and nothing else. */
function viewerAllowlist(): string[] {
  return emailList(process.env.VIEWER_EMAILS);
}

/** What a signed-in caller is allowed to be, or null for nobody we know. */
export type Role = 'admin' | 'viewer';

/**
 * The caller's role, from the two allowlists.
 *
 * Admin wins when an address is on both: the lists are hand-maintained context, so
 * an overlap is a typo, and resolving it towards *less* access would silently
 * demote the person maintaining them.
 */
function roleFor(email: string): Role | null {
  if (!email) return null;
  if (allowlist().includes(email)) return 'admin';
  if (viewerAllowlist().includes(email)) return 'viewer';
  return null;
}

function siteUrl(): string {
  return (process.env.SITE_URL ?? '').replace(/\/+$/, '');
}

export function shareUrl(slug: string, rev: number): string {
  return `${siteUrl()}/${slug}/${rev}`;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function readJsonWithEtag<T>(
  bucket: string,
  key: string,
): Promise<{ value: T | null; etag: string | null }> {
  try {
    const res = await s3().send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    const bytes = await res.Body!.transformToByteArray();
    return {
      value: JSON.parse(Buffer.from(bytes).toString('utf-8')) as T,
      etag: res.ETag ?? null,
    };
  } catch (err: any) {
    if (isNotFoundError(err)) return { value: null, etag: null };
    throw err;
  }
}

async function readJson<T>(bucket: string, key: string): Promise<T | null> {
  return (await readJsonWithEtag<T>(bucket, key)).value;
}

async function writeJson(
  bucket: string,
  key: string,
  obj: unknown,
  cacheControl: string,
): Promise<void> {
  await s3().send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: JSON.stringify(obj),
      ContentType: 'application/json; charset=utf-8',
      CacheControl: cacheControl,
    }),
  );
}

/**
 * Atomically read-modify-write a JSON object using S3 conditional writes
 * (optimistic concurrency): the write is guarded by `IfMatch` on the ETag that
 * was read, or `IfNoneMatch: *` when creating, and the whole cycle retries when
 * a concurrent writer wins the race.
 *
 * Used for metadata.json and for comment threads, both of which take concurrent
 * writers (a publish while a reviewer comments, two reviewers at once).
 */
async function mutateJson<T>(
  bucket: string,
  key: string,
  cacheControl: string,
  initial: () => T,
  mutate: (current: T) => T | void,
): Promise<T> {
  const maxAttempts = 8;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const { value, etag } = await readJsonWithEtag<T>(bucket, key);
    const current = value ?? initial();
    const next = (mutate(current) ?? current) as T;
    try {
      await s3().send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: JSON.stringify(next),
          ContentType: 'application/json; charset=utf-8',
          CacheControl: cacheControl,
          ...(etag ? { IfMatch: etag } : { IfNoneMatch: '*' }),
        }),
      );
      return next;
    } catch (err) {
      if (isPreconditionError(err) && attempt < maxAttempts - 1) {
        await sleep(50 * 2 ** attempt + Math.floor(Math.random() * 50));
        continue;
      }
      throw err;
    }
  }
  throw new Error('Could not update object after repeated conflicts.');
}

const mutateMetadata = (mutate: (meta: Metadata) => Metadata | void): Promise<Metadata> =>
  mutateJson<Metadata>(
    env('METADATA_BUCKET'),
    env('METADATA_KEY'),
    NO_CACHE,
    emptyMetadata,
    (meta) => {
      // Tolerate a pre-existing file written before `projects` existed.
      meta.projects ??= {};
      return mutate(meta) ?? undefined;
    },
  );

async function readMetadata(): Promise<Metadata> {
  const meta = await readJson<Metadata>(env('METADATA_BUCKET'), env('METADATA_KEY'));
  if (!meta) return emptyMetadata();
  meta.projects ??= {};
  return meta;
}

/** Regenerate the public manifest from the private index. */
async function writeManifest(project: ProjectEntry): Promise<void> {
  await writeJson(
    env('ASSETS_BUCKET'),
    manifestKey(project.slug),
    buildManifest(project),
    LIVE_CACHE,
  );
}

async function deleteByPrefix(bucket: string, prefix: string): Promise<void> {
  let token: string | undefined;
  do {
    const listed = await s3().send(
      new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: token }),
    );
    const objects = (listed.Contents ?? []).map((o) => ({ Key: o.Key! }));
    if (objects.length) {
      await s3().send(
        new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: objects } }),
      );
    }
    token = listed.IsTruncated ? listed.NextContinuationToken : undefined;
  } while (token);
}

async function deleteQuietly(bucket: string, key: string): Promise<void> {
  await s3()
    .send(new DeleteObjectCommand({ Bucket: bucket, Key: key }))
    .catch(() => undefined);
}

/**
 * Drop edge caches for a project. Only needed on delete: revision content is
 * immutable and every other object has a 5–60s TTL.
 */
async function invalidateProject(slug: string): Promise<void> {
  const distId = process.env.DISTRIBUTION_ID;
  if (!distId) return;
  const paths = [`/${slug}/*`, `/${manifestKey(slug)}`];
  await cloudfront()
    .send(
      new CreateInvalidationCommand({
        DistributionId: distId,
        InvalidationBatch: {
          CallerReference: `del-${slug}-${Date.now()}`,
          Paths: { Quantity: paths.length, Items: paths },
        },
      }),
    )
    .catch((e) => console.error('CloudFront invalidation failed', e));
}

// ---------------------------------------------------------------------------
// Processor (S3 event)
// ---------------------------------------------------------------------------

/** First 12 bytes of an object — enough for the GLB header. */
async function readHeader(bucket: string, key: string): Promise<Uint8Array> {
  const res = await s3().send(
    new GetObjectCommand({ Bucket: bucket, Key: key, Range: 'bytes=0-11' }),
  );
  return res.Body!.transformToByteArray();
}

async function handleS3Event(event: any): Promise<void> {
  const staging = env('STAGING_BUCKET');
  const assets = env('ASSETS_BUCKET');

  for (const record of event.Records ?? []) {
    const rawKey: string = record?.s3?.object?.key ?? '';
    const parsed = parseUploadKey(rawKey);
    if (!parsed) {
      console.error('Ignoring upload with an unrecognized key', rawKey);
      continue;
    }
    const { slug, rev } = parsed;
    const decodedKey = decodeURIComponent(rawKey.replace(/\+/g, ' '));

    try {
      // Reject an oversized object from the event metadata, before touching it.
      const bytes: number = record.s3.object.size ?? 0;
      if (bytes > MAX_MODEL_BYTES) {
        throw new Error(
          `Model is too large (${Math.round(bytes / 1048576)} MB); the limit is ` +
            `${MAX_MODEL_BYTES / 1048576} MB.`,
        );
      }
      if (bytes === 0) throw new Error('Uploaded file is empty.');

      const header = await readHeader(staging, decodedKey);
      if (!looksLikeGlb(header)) {
        throw new Error(
          'Not a binary glTF file. Export a .glb (glTF 2.0 binary) — .gltf, .stl ' +
            'and .step files are not supported.',
        );
      }

      // Copy rather than round-trip the bytes through this function.
      await s3().send(
        new CopyObjectCommand({
          Bucket: assets,
          Key: modelKey(slug, rev),
          CopySource: encodeURI(`${staging}/${decodedKey}`),
          ContentType: 'model/gltf-binary',
          CacheControl: IMMUTABLE_CACHE,
          MetadataDirective: 'REPLACE',
        }),
      );

      // Flip the revision to ready and recompute the project's latest pointer.
      let project: ProjectEntry | undefined;
      let source: SourceProvenance | null = null;
      await mutateMetadata((meta) => {
        const proj = meta.projects[slug];
        if (!proj) throw new Error(`Unknown project "${slug}" — publish was not reserved.`);
        const entry = proj.revisions[String(rev)];
        if (!entry) throw new Error(`Revision ${rev} of "${slug}" was not reserved.`);
        entry.status = 'ready';
        entry.publishedAt = new Date().toISOString();
        entry.bytes = bytes;
        entry.commentCount ??= 0;
        proj.latest = computeLatest(proj);
        project = proj;
        source = entry.source ?? null;
      });

      // The viewer needs the manifest before the URL is usable, so publish it
      // before the status flips to ready.
      if (project) await writeManifest(project);

      // Pre-create the thread so the viewer's fetch is a cache hit, not a 404.
      const existing = await readJson<{ comments: Comment[] }>(
        assets,
        commentsKey(slug, rev),
      );
      if (!existing) {
        await writeJson(assets, commentsKey(slug, rev), { comments: [] }, LIVE_CACHE);
      }

      // The provenance rides along here, from the same metadata entry the manifest
      // is built from, so `get_publish_status` can answer "what commit was this?"
      // without a second fetch and without a second source of truth.
      await writeJson(
        assets,
        statusKey(slug, rev),
        {
          status: 'ready',
          project: slug,
          revision: rev,
          url: shareUrl(slug, rev),
          ...(source ? { source } : {}),
        },
        NO_CACHE,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error('Publish processing failed', slug, rev, message);
      await mutateMetadata((meta) => {
        const entry = meta.projects[slug]?.revisions[String(rev)];
        if (entry) {
          entry.status = 'error';
          entry.error = message;
        }
      }).catch((e) => console.error('Could not record the failure in metadata', e));
      await writeJson(
        assets,
        statusKey(slug, rev),
        { status: 'error', project: slug, revision: rev, error: message },
        NO_CACHE,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Router (HTTP API)
// ---------------------------------------------------------------------------

function json(statusCode: number, body: unknown) {
  return {
    statusCode,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  };
}

function parseBody(event: any): any {
  if (!event?.body) return {};
  const raw = event.isBase64Encoded
    ? Buffer.from(event.body, 'base64').toString('utf-8')
    : event.body;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function callerEmail(event: any): string {
  const claims = event?.requestContext?.authorizer?.jwt?.claims ?? {};
  return String(claims.email ?? '').trim().toLowerCase();
}

export function actionFromPath(event: any): string {
  const path: string = event?.requestContext?.http?.path ?? event?.rawPath ?? '';
  const seg = path.split('/').filter(Boolean).pop() ?? '';
  return seg.toLowerCase();
}

/**
 * Reserve a revision and hand back a presigned PUT plus the final share URL.
 *
 * Authorized by API Gateway's IAM authorizer: the caller signs with AWS
 * credentials, which is what lets a scripted workflow publish without an OAuth
 * dance. The URL is returned before the upload happens, so the caller can print
 * it immediately and poll `status/<slug>/<rev>.json` for readiness.
 *
 * Three optional fields make a retry safe, because revision numbers are never
 * reused and a client that retries blindly spends them:
 *
 *   contentHash  sha256 of the model. When it matches the latest ready revision
 *                the existing revision is returned with no uploadUrl — nothing is
 *                reserved, nothing is uploaded. `force: true` publishes anyway.
 *   revision     Re-presign an upload for a revision that was already reserved
 *                but never finished, instead of taking a new number.
 *
 * And one that records where the model came from:
 *
 *   source       Repository, commit, path and rebuild command (normalizeSource).
 *                Normally the publish client lifts this straight out of the .glb's
 *                `asset.extras.source`, so it cannot drift from the bytes it
 *                describes; passing it here overrides the file.
 *
 * ContentType is deliberately left out of the signed request so a plain
 * `curl -T` (which sends application/octet-stream) still matches the signature;
 * the processor sets the real Content-Type when it copies the object.
 */
async function actionPublish(event: any) {
  // Validate before reading any configuration, so a bad request is answered as
  // a bad request rather than as whatever the environment happens to be missing.
  const body = parseBody(event);
  const slug = normalizeSlug(body.project ?? body.slug);
  const title = optionalText(body.title, MAX_TITLE_LEN);
  const notes = optionalText(body.notes ?? body.revisionNotes, MAX_NOTES_LEN);
  const filename = sanitizeFilename(body.filename);
  const contentHash = normalizeContentHash(body.contentHash);
  const source = normalizeSource(body.source);
  const force = body.force === true || body.force === 'true';
  const resuming = body.revision !== undefined && body.revision !== null;
  const resumeRev = resuming ? parseRevision(body.revision) : null;
  const now = new Date().toISOString();

  const staging = env('STAGING_BUCKET');
  const assets = env('ASSETS_BUCKET');

  // Read first, then mutate — the same shape actionDelete uses, so a 404 or a
  // 409 answers without rewriting metadata. Two publishes racing on the same
  // project could still both get past this; the conditional write below is what
  // keeps the index itself consistent.
  const existing = (await readMetadata()).projects[slug];

  if (resumeRev !== null) {
    if (!existing) return json(404, { error: `No such project "${slug}"` });
    const check = revisionForResume(existing, resumeRev);
    if (!check.ok) return json(check.status, { error: check.error });
  } else if (existing && !force) {
    const duplicate = findDuplicateRevision(existing, contentHash);
    if (duplicate) {
      return json(200, {
        project: slug,
        revision: duplicate.rev,
        url: shareUrl(slug, duplicate.rev),
        statusUrl: `${siteUrl()}/${statusKey(slug, duplicate.rev)}`,
        deduped: true,
        publishedAt: duplicate.publishedAt ?? null,
        // No uploadUrl: there is nothing to upload. Title, notes and source are not
        // applied either — an existing revision's text is edited from /admin, and
        // its provenance describes bytes that have not changed. That last one is
        // only reachable by overriding `source` explicitly: when it comes from
        // inside the .glb, a different commit is different bytes and never lands
        // here at all.
        message:
          `Revision ${duplicate.rev} already holds these exact bytes; nothing was published. ` +
          'Pass force to publish them again as a new revision.',
      });
    }
  }

  let rev = resumeRev ?? 0;
  await mutateMetadata((meta) => {
    if (resumeRev === null) {
      rev = reserveRevision(meta, slug, { title, notes, filename, contentHash, source, now });
      return;
    }
    // Resume: the same number, back to processing, with whatever the caller
    // supplied this time. Re-checked inside the mutation because the read above
    // and this write are not one atomic step.
    const project = meta.projects[slug];
    const check = project ? revisionForResume(project, resumeRev) : null;
    if (!project || !check?.ok) {
      throw new BadRequest(check && !check.ok ? check.error : `No such project "${slug}"`);
    }
    if (title) project.title = title;
    const entry = check.entry;
    entry.status = 'processing';
    entry.filename = filename;
    if (notes !== null) entry.notes = notes;
    if (contentHash !== null) entry.contentHash = contentHash;
    if (source !== null) entry.source = source;
    delete entry.error;
    delete entry.publishedAt;
    delete entry.bytes;
  });

  await writeJson(
    assets,
    statusKey(slug, rev),
    { status: 'processing', project: slug, revision: rev },
    NO_CACHE,
  );

  const key = uploadKey(slug, rev);
  const uploadUrl = await getSignedUrl(
    s3(),
    new PutObjectCommand({ Bucket: staging, Key: key }),
    { expiresIn: 900 },
  );

  return json(200, {
    project: slug,
    revision: rev,
    url: shareUrl(slug, rev),
    statusUrl: `${siteUrl()}/${statusKey(slug, rev)}`,
    uploadUrl,
    key,
    expiresIn: 900,
    ...(resumeRev === null ? {} : { resumed: true }),
  });
}

/**
 * Whether reviewers may post feedback. Closed while this host is being replaced:
 * existing threads stay readable, but nothing new is accepted. Checked before the
 * body is even parsed, so a closed endpoint reads and writes nothing.
 */
export const COMMENTS_OPEN = false;

/** Public comment submission. */
async function actionComment(event: any) {
  if (!COMMENTS_OPEN) {
    return json(410, { error: 'Commenting is closed on this site.' });
  }
  const body = parseBody(event);
  const slug = normalizeSlug(body.project ?? body.slug);
  const rev = parseRevision(body.revision ?? body.rev);
  const { name, text } = validateComment(body);

  const assets = env('ASSETS_BUCKET');

  // Only a published revision accepts feedback — this also stops the endpoint
  // from being used to create arbitrary objects.
  const meta = await readMetadata();
  const entry = meta.projects[slug]?.revisions[String(rev)];
  if (!entry || entry.status !== 'ready') {
    return json(404, { error: 'No such revision' });
  }

  let full = false;
  const thread = await mutateJson<{ comments: Comment[] }>(
    assets,
    commentsKey(slug, rev),
    LIVE_CACHE,
    () => ({ comments: [] }),
    (current) => {
      current.comments ??= [];
      if (current.comments.length >= MAX_COMMENTS_PER_REVISION) {
        full = true;
        return;
      }
      current.comments.push({ name, text, at: new Date().toISOString() });
    },
  );

  if (full) {
    return json(409, {
      error: `This revision already has the maximum of ${MAX_COMMENTS_PER_REVISION} comments.`,
    });
  }

  // Keep the count in the index (the admin roll-up reads it to know which
  // threads to fetch) and in the manifest (the viewer shows it in the nav).
  let project: ProjectEntry | undefined;
  await mutateMetadata((m) => {
    const e = m.projects[slug]?.revisions[String(rev)];
    if (e) e.commentCount = thread.comments.length;
    project = m.projects[slug];
  }).catch((e) => console.error('Could not update the comment count', e));
  if (project) {
    await writeManifest(project).catch((e) =>
      console.error('Could not refresh the manifest', e),
    );
  }

  // Return the thread so the poster sees their comment without waiting on the
  // CDN copy to expire.
  return json(200, { comments: thread.comments });
}

/**
 * One page of the admin project list.
 *
 * Two shapes, because the page needs both:
 *
 *   {}                              the next `limit` projects from `offset`,
 *                                   each with its 10 newest revisions
 *   { project, revisionLimit }      that one project, with every revision —
 *                                   what "Show all revisions" asks for
 *
 * `total` is the number of projects that exist, so the UI can say "20 of 63"
 * and know whether to offer another page.
 */
async function actionList(event: any) {
  const body = parseBody(event);
  const one = body.project ?? body.slug;
  const slug = one === undefined || one === null ? null : normalizeSlug(one);
  const page = parsePage(body, { limit: DEFAULT_LIST_LIMIT, max: MAX_LIST_LIMIT });
  // Asking for one project by name means asking for all of it; a page of many
  // projects gets the short per-project window.
  const revisionLimit =
    body.revisionLimit === undefined || body.revisionLimit === null
      ? slug === null
        ? DEFAULT_REVISION_LIMIT
        : MAX_REVISION_LIMIT
      : Math.min(
          Math.max(nonNegativeInt(body.revisionLimit, 'revisionLimit'), 1),
          MAX_REVISION_LIMIT,
        );

  const meta = await readMetadata();

  if (slug !== null) {
    const project = meta.projects[slug];
    if (!project) return json(404, { error: 'No such project' });
    const { projects } = pageOfProjects({ projects: { [slug]: project } }, {
      limit: 1,
      offset: 0,
      revisionLimit,
    });
    return json(200, { projects, total: 1, offset: 0, limit: 1, siteUrl: siteUrl() });
  }

  const { projects, total } = pageOfProjects(meta, { ...page, revisionLimit });
  return json(200, {
    projects,
    total,
    offset: page.offset,
    limit: page.limit,
    siteUrl: siteUrl(),
  });
}

/**
 * One page of the read-only catalog, for `/browse`.
 *
 * The same two shapes `actionList` takes, so the page can offer "Show all
 * revisions" on a card the same way `/admin` does:
 *
 *   {}                              the next `limit` projects from `offset`
 *   { project, revisionLimit }       that one project, with every revision
 *
 * `role` rides along in the response so the page knows whether to offer a link to
 * `/admin`, which saves a second round trip purely to ask who the caller is. It is
 * a rendering hint and nothing more — every admin action re-derives the role
 * server-side, so a reader tampering with the response gains a link, not access.
 */
async function actionBrowse(event: any) {
  const body = parseBody(event);
  const one = body.project ?? body.slug;
  const slug = one === undefined || one === null ? null : normalizeSlug(one);
  const page = parsePage(body, { limit: DEFAULT_LIST_LIMIT, max: MAX_LIST_LIMIT });
  const revisionLimit =
    body.revisionLimit === undefined || body.revisionLimit === null
      ? slug === null
        ? DEFAULT_REVISION_LIMIT
        : MAX_REVISION_LIMIT
      : Math.min(
          Math.max(nonNegativeInt(body.revisionLimit, 'revisionLimit'), 1),
          MAX_REVISION_LIMIT,
        );

  const role = roleFor(callerEmail(event));
  const meta = await readMetadata();

  if (slug !== null) {
    const project = meta.projects[slug];
    // A project with nothing published answers 404 here exactly as a missing one
    // does: to a reader they are the same thing, and distinguishing them would
    // report that a publish was attempted.
    const { projects } = project
      ? pageOfCatalog({ projects: { [slug]: project } }, { limit: 1, offset: 0, revisionLimit })
      : { projects: [] };
    if (!projects.length) return json(404, { error: 'No such project' });
    return json(200, { projects, total: 1, offset: 0, limit: 1, siteUrl: siteUrl(), role });
  }

  const { projects, total } = pageOfCatalog(meta, { ...page, revisionLimit });
  return json(200, {
    projects,
    total,
    offset: page.offset,
    limit: page.limit,
    siteUrl: siteUrl(),
    role,
  });
}

async function actionEdit(event: any) {
  const body = parseBody(event);
  const slug = normalizeSlug(body.project ?? body.slug);
  const hasRevision = body.revision !== undefined && body.revision !== null;
  const rev = hasRevision ? parseRevision(body.revision) : null;

  let notFound = false;
  let project: ProjectEntry | undefined;
  await mutateMetadata((meta) => {
    const proj = meta.projects[slug];
    if (!proj) {
      notFound = true;
      return;
    }
    if ('title' in body) proj.title = optionalText(body.title, MAX_TITLE_LEN);
    if (rev !== null) {
      const entry = proj.revisions[String(rev)];
      if (!entry) {
        notFound = true;
        return;
      }
      if ('notes' in body) entry.notes = optionalText(body.notes, MAX_NOTES_LEN);
    }
    project = proj;
  });

  if (notFound || !project) return json(404, { error: 'No such project or revision' });
  await writeManifest(project);
  return json(200, { project: buildManifest(project) });
}

/**
 * Delete a single revision, or the whole project when `revision` is omitted.
 *
 * A deleted revision number is not returned to the pool: `nextRev` only ever
 * moves forward, so a future publish can never land on a path that a browser or
 * the CDN still has cached under the old immutable Cache-Control.
 */
async function actionDelete(event: any) {
  const assets = env('ASSETS_BUCKET');
  const body = parseBody(event);
  const slug = normalizeSlug(body.project ?? body.slug);
  const hasRevision = body.revision !== undefined && body.revision !== null;
  const rev = hasRevision ? parseRevision(body.revision) : null;

  const meta = await readMetadata();
  const project = meta.projects[slug];
  if (!project) return json(404, { error: 'No such project' });
  if (rev !== null && !project.revisions[String(rev)]) {
    return json(404, { error: 'No such revision' });
  }

  if (rev === null) {
    await deleteByPrefix(assets, `${slug}/`);
    await deleteByPrefix(assets, `${COMMENTS_PREFIX}${slug}/`);
    await deleteByPrefix(assets, `${STATUS_PREFIX}${slug}/`);
    await deleteQuietly(assets, manifestKey(slug));
    await mutateMetadata((m) => {
      delete m.projects[slug];
    });
    await invalidateProject(slug);
    return json(200, { deleted: { project: slug } });
  }

  await deleteByPrefix(assets, `${slug}/${rev}/`);
  await deleteQuietly(assets, commentsKey(slug, rev));
  await deleteQuietly(assets, statusKey(slug, rev));

  let updated: ProjectEntry | undefined;
  await mutateMetadata((m) => {
    const proj = m.projects[slug];
    if (!proj) return;
    delete proj.revisions[String(rev)];
    proj.latest = computeLatest(proj);
    updated = proj;
  });
  if (updated) await writeManifest(updated);
  await invalidateProject(slug);
  return json(200, { deleted: { project: slug, revision: rev } });
}

/**
 * Admin roll-up: recent comments across every project, one page at a time.
 *
 * The page is sliced over `feedbackTargets` — revisions with feedback, from the
 * private index — *before* any thread is read, so the S3 fan-out is bounded by
 * the page size instead of by everything ever published.
 *
 * The consequence is worth being explicit about: a page boundary is a revision
 * thread, not a comment, so a page can return more than `limit` comments. That
 * is the price of not reading every thread to find out which comments are recent,
 * and it is the right one — `total` counts commented revisions, and the ordering
 * within the page is still newest comment first.
 */
async function actionFeedback(event: any) {
  const assets = env('ASSETS_BUCKET');
  const page = parsePage(parseBody(event), {
    limit: DEFAULT_FEEDBACK_LIMIT,
    max: MAX_FEEDBACK_LIMIT,
  });
  const meta = await readMetadata();

  const all = feedbackTargets(meta);
  const targets = all.slice(page.offset, page.offset + page.limit);

  const items: Array<Comment & { project: string; title: string | null; revision: number; url: string }> = [];
  const CONCURRENCY = 8;
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = next++;
      if (i >= targets.length) return;
      const t = targets[i];
      const thread = await readJson<{ comments: Comment[] }>(
        assets,
        commentsKey(t.slug, t.rev),
      ).catch(() => null);
      for (const c of thread?.comments ?? []) {
        items.push({
          ...c,
          project: t.slug,
          title: t.title,
          revision: t.rev,
          url: shareUrl(t.slug, t.rev),
        });
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, targets.length) }, worker),
  );

  items.sort((a, b) => (b.at ?? '').localeCompare(a.at ?? ''));
  return json(200, {
    items: items.slice(0, MAX_FEEDBACK_ITEMS),
    total: all.length,
    offset: page.offset,
    limit: page.limit,
  });
}

const ADMIN_ACTIONS = new Set(['list', 'edit', 'delete', 'feedback']);
/** Read-only actions: the published catalog, open to either role. */
const READ_ACTIONS = new Set(['browse']);

async function handleHttp(event: any) {
  const action = actionFromPath(event);

  // Both sets of Cognito-authorized actions re-check the caller's email here,
  // behind the JWT authorizer. `publish` is authorized by SigV4 and `comment` is
  // public, so neither carries an email to check.
  //
  // One user pool issues tokens for both roles, and API Gateway's authorizer
  // cannot tell them apart — a read-only user's token is a valid pool token that
  // reaches every JWT route. So this check is the *only* thing between a reader
  // and `/delete`, which is why each test is a positive assertion about the role
  // rather than a check that the caller is not a stranger.
  if (ADMIN_ACTIONS.has(action) && roleFor(callerEmail(event)) !== 'admin') {
    return json(403, { error: 'Not authorized' });
  }
  if (READ_ACTIONS.has(action) && roleFor(callerEmail(event)) === null) {
    return json(403, { error: 'Not authorized' });
  }

  try {
    switch (action) {
      case 'publish':
        return await actionPublish(event);
      case 'comment':
        return await actionComment(event);
      case 'list':
        return await actionList(event);
      case 'browse':
        return await actionBrowse(event);
      case 'edit':
        return await actionEdit(event);
      case 'delete':
        return await actionDelete(event);
      case 'feedback':
        return await actionFeedback(event);
      default:
        return json(404, { error: `Unknown action: ${action}` });
    }
  } catch (err) {
    if (err instanceof BadRequest) {
      console.warn('Rejected request', action, err.message);
      return json(400, { error: err.message });
    }
    // Anything else is ours, not the caller's: log the detail, return a generic
    // message so an internal failure never leaks configuration into a response.
    console.error('Action failed', action, err);
    return json(500, { error: 'Something went wrong handling that request.' });
  }
}

// ---------------------------------------------------------------------------
// Entry point — dispatch by event shape
// ---------------------------------------------------------------------------

export const handler = async (event: any): Promise<any> => {
  if (event && Array.isArray(event.Records) && event.Records[0]?.s3) {
    await handleS3Event(event);
    return;
  }
  return handleHttp(event);
};
