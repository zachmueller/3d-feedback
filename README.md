# 3d-feedback

Serverless host for sharing 3D models (`.glb`) with reviewers, at
**`3d.zach.nz`**. A project accumulates numbered revisions; each revision has its
own public URL, its own feedback thread, and prev/next links to its neighbours:

```
https://3d.zach.nz/towel-clip/3      a specific revision
https://3d.zach.nz/towel-clip        the latest revision
```

The workflow it exists for: iterate on a design in FreeCAD, publish a snapshot
from the CLI, send the link, read the comments, iterate again.

> **Commenting is closed.** This host is being retired in favour of a replacement,
> so `POST /comment` answers 410 and the viewer shows a notice in place of the
> form. Existing threads still display, and `/admin`'s feedback roll-up still
> reads them. The switch is `COMMENTS_OPEN` in `lib/lambda/handler.ts`, plus the
> `hidden` form in `viewer-app/index.html`.

> **`3d.zach.nz` was released on 2026-12-07.** The name now belongs to the new
> system, in a different AWS account, which owns its DNS records. This host runs
> with `threedHost:domainEnabled` set to `false`, so it has no alias and no
> certificate, and old revisions stay readable at its CloudFront address
> (`https://d1xt7llfqzners.cloudfront.net/<project>/<rev>`). The `3d.zach.nz`
> URLs and the custom-domain steps below describe how it used to run. Don't turn
> the domain back on here: the name is no longer this host's.

Reviewers need no account — they tumble/zoom/pan the model in the browser, snap to
a side from the navigation cube, toggle individual parts of an assembly, step
through earlier revisions, and leave feedback that can point at exactly the view
they mean. Publishing and administration are yours alone; a second, read-only
allowlist can sign in to **`/browse`** and see everything published without being
able to change any of it.

## Architecture

```
                            ┌──────────────────────────────────────────────────┐
  reviewer ────────────────▶│ CloudFront (one distribution, OAC)               │
                            │  /                    → 302 /login               │
                            │  /<proj>[/<rev>]      → viewer SPA   (60s)       │
                            │  *.glb                → model        (1yr)       │
                            │  /projects|comments|status/*         (5s)        │
                            │  /viewer/* /app/*                   (60s)       │
                            │  /login /admin /browse → app/*.html  (60s)       │
                            └───────────────┬──────────────────────────────────┘
                                            │ OAC (private)
                                     ┌──────▼────────┐
                                     │ assets bucket │ <proj>/<rev>/model.glb
                                     └──────▲────────┘ projects/ comments/ status/
                                            │            app/ viewer/
  you ──publish.sh──▶ HTTP API ──▶ ┌────────┴─────┐   ┌─────────────────┐
       (SigV4)        /publish     │   Lambda     │──▶│ metadata bucket │
                                   │ (handler.ts) │   └─────────────────┘
  reviewer ─────────▶ /comment ───▶└──────▲───────┘      metadata.json
       (public, throttled)                │ S3 event (prefix uploads/)
  you (Google) ─────▶ /list /edit  ┌──────┴────────┐
                      /delete      │ staging bucket│◀── presigned PUT
                      /feedback    └───────────────┘    (30-day lifecycle)
  reader (Google) ──▶ /browse
```

**Three S3 buckets**, all private:

- `assets` — served only through CloudFront. Holds `<slug>/<rev>/model.glb`, the
  public manifests, comment threads, publish status, and both SPAs.
- `staging` — presigned `PUT` target; a `uploads/` create event triggers the
  processor; 30-day lifecycle.
- `metadata` — `metadata.json`, the private index and source of truth.

**One Lambda** dispatches by event shape: HTTP API router (`publish`, `comment`,
`list`, `edit`, `delete`, `feedback`) or S3 processor. Every JSON
read-modify-write uses S3 conditional writes (`IfMatch` on the ETag, retry on
412/409), so concurrent publishes and comments are safe without reserved
concurrency or a database.

**Three auth models on one API:**

| Route | Auth | Why |
|---|---|---|
| `POST /publish` | `AWS_IAM` (SigV4) | A script with AWS credentials can publish; no OAuth dance |
| `POST /list`, `/edit`, `/delete`, `/feedback` | Cognito JWT + **admin** allowlist | Human admin, Google sign-in, allowlist re-checked per request |
| `POST /browse` | Cognito JWT + **either** allowlist | Read-only catalog; see [Two kinds of account](#two-kinds-of-account) |
| `POST /comment` | none, throttled 5 rps | Reviewers comment without an account |

### Two kinds of account

`threedHost:allowedEmails` are admins. `threedHost:viewerEmails` are readers: they
sign in with Google exactly the same way and get `/browse`, a paged list of every
published project and revision with its notes, size, date, comment count and "built
from" provenance — the same cards `/admin` shows, minus every button that changes
something. No rename, no notes, no delete, no feedback roll-up, and no `/admin`.

There is **one user pool and one JWT authorizer**, so a reader's token reaches every
Cognito route and API Gateway cannot tell the two roles apart. The handler's
per-request email check is therefore the only thing standing between a reader and
`POST /delete`, which is why it is a positive test for the `admin` role rather than
a check that the caller is not a stranger, and why `test/handler.test.ts` asserts
each admin action refuses a reader individually. The alternative — a second user
pool, or Cognito groups — would put the role in the token but move the source of
truth out of this repository and into console state that can drift from the
allowlist gating sign-up.

The two gates that already existed keep their division of labour: the pre-signup
trigger accepts either list and answers "may this person have an account at all?",
and the handler answers "what may this account do?". An address on both lists is
an admin; adding or removing a reader is a deploy.

Both roles land on `/browse` after signing in at `/login`, and admins get a link on
from there — a reader has no business on `/admin`, and landing everyone on the page
both roles can use avoids a role lookup purely to decide where to go. Deep links
are unaffected: signing in from `/admin` returns to `/admin`.

`/browse` returns the same projection of a revision the public manifest does
(`publicRevision`), so `contentHash`, `filename`, `error` and `status` cannot reach
it, and a project whose only publish failed is absent rather than listed as a dead
card.

### The two admin listings are paged

`/list` and `/feedback` both grow with everything ever published, so neither
returns the whole set. Both take `{ limit, offset }` and answer with a `total`;
`/admin` shows one page and offers to load the next.

- **`/list`** returns 20 projects, each with its 10 newest revisions plus a
  `revisionCount`. Pass `{ project: "<slug>", revisionLimit: 500 }` for one
  project's full history — that is what "Show all" on the card does. `limit` is
  clamped to 100.
- **`/feedback`** pages over *revisions that have comments*, newest first, and
  reads only that page's threads. Before this it read one S3 object per commented
  revision on every single page load, then discarded all but 200 comments.
  The consequence to know about: a page boundary is a thread, not a comment, so a
  page can return more comments than `limit`. Ordering the comments themselves
  would mean reading every thread to find out which are recent — the exact
  fan-out being avoided. `total` counts commented revisions.

### Signing in, and staying signed in

Token lifetimes are set explicitly on the user pool client — 60-minute ID and
access tokens, a **90-day refresh token** — rather than left to Cognito's
defaults, because the refresh window is the only one a human feels: it decides
how often signing in again is unavoidable. Refresh token rotation is deliberately
off; it invalidates the previous token within a minute, so two admin tabs
refreshing at once would race and lose the session.

The admin app treats a failed refresh as recoverable unless Cognito says the grant
itself is dead (`invalid_grant`). A throttle, a 5xx or a dropped connection is
retried with backoff and **leaves the tokens in place** — discarding a 90-day
session over one bad network moment is what used to make sign-ins feel weekly. It
also refreshes 5 minutes ahead of expiry, on a timer while a tab is open, and
shares one in-flight refresh across concurrent requests.

When a sign-in genuinely is needed the app goes straight to Google rather than to
a page with a button on it, so the usual case is an invisible redirect; a guard
stops that from looping if the round trip comes back still unauthenticated. And
because localStorage is per-origin, arriving on the CloudFront domain redirects to
the custom domain — otherwise a signed-in session simply looks absent.

## Why one viewer SPA, not per-revision HTML

`viewer/index.html` serves every project and revision; a CloudFront function
rewrites `/<proj>` and `/<proj>/<rev>` to it, and the viewer reads the project
and revision back out of `location.pathname`. Generating an HTML page per
revision would freeze old revisions on old viewer code — a rendering fix would
never reach the links already sent out.

The consequence to remember: **CloudFront picks a cache behavior from the
incoming URI, before the function rewrites it.** So `/<proj>/<rev>` is served by
the *default* behavior, which is why the default behavior has a 60-second TTL and
the only 1-year cache is the separate `*.glb` behavior. `test/stack.test.ts`
asserts this, because getting it wrong caches every share URL for a year.

## The viewer: trackball, navigation cube and view references

### Moving around

The camera is a **trackball**, not an orbit. OrbitControls keeps the camera's up
fixed and stops dead at the poles, so a view just past straight-down could only be
reached by swinging all the way round the other way; a trackball tumbles in any
direction. Left-drag tumbles, right-drag pans, the wheel or a trackpad pinch zooms,
and on a phone one finger tumbles and two pinch and pan.

Wheel zoom is handled by the viewer itself rather than the controls, on the event,
exponentially. Both stock behaviours were wrong on a Mac: OrbitControls applied the
dolly inside its wheel handler and recorded the result, so the render-on-demand
loop saw nothing to draw and the zoom only appeared when something else moved; and
TrackballControls damps the wheel and scales it for a notched mouse, which a
trackpad's stream of tiny deltas — and a pinch, which macOS delivers as ctrl+wheel —
barely moves.

A tumbled camera can end up rolled. The **navigation cube** in the corner puts it
back. It turns with the model, and each face is drawn as a faint 3×3 grid: the
middle square looks straight at that side, a square along an edge looks along the
edge's diagonal (45° between the two faces), and a corner square looks from the
corner — a true isometric view, 35.26° up. That is 26 directions, each a short
glide that keeps the zoom and pan. Hovering lights up the whole region a click
would pick, across every face that shares it, so a corner shows as one target on
its three faces; on a phone it lights up while the finger is down. **Reset** glides
back to the opening view.

A glide slerps the camera's orientation to the end pose's, and the end pose is
computed with the camera convention (`Matrix4.lookAt(eye, target, up)`, what
`camera.lookAt` uses), so its last frame *is* the resting state. An earlier version
used a plain `Object3D.lookAt`, which aims +Z rather than a camera's −Z at the
target: every glide headed for the mirror-image view and flipped round at the end.

The cube's labels and its X/Y/Z triad are in the **model's** axes, Z up, the frame
the part was designed in — not three.js's Y-up scene. Exports map Z-up to glTF's
Y-up as (x, y, z) → (x, z, −y), and the viewer undoes that for everything it shows a
person. The conventions are FreeCAD's: Front looks at the XZ plane from −Y, Right
from +X, and Top looks down Z with +Y up the screen (Bottom, its mirror, with −Y up
the screen and +X still on the right).

### View references

A comment can say exactly where it is looking from, the way a video comment can
carry a timestamp:

```
the arm looks thin from underneath @view(az=-35,el=-20,zoom=1.6) and the gap to
the wall is tight @view(az=90,el=10,zoom=1.2,parts=111)
```

Each one renders as a chip; clicking it glides the camera there, restores the parts
it recorded and scrolls the model back into view. A comment can hold as many as it
likes. The author never types one: **Insert current view** under the comment box
drops the current view at the caret, and so does typing `@` at the start of a word
and pressing Enter.

| Field | Meaning | Written when |
|---|---|---|
| `az` | Degrees about the vertical: the direction the camera looks *from*. 0 = Front (−Y), 90 = Right (+X), 180 = Back, −90 = Left | always |
| `el` | Degrees above the XY plane: 90 = Top, −90 = Bottom | always |
| `zoom` | Framing distance ÷ current distance, so 2 is twice as close. Independent of the model's size and the window's shape | always |
| `roll` | Degrees the camera is turned about its view axis, away from "Z up the screen" (at a pole: from "+Y up", or "−Y up" looking from below) | non-zero |
| `pan` | The point looked at, as `x,y,z` model units (mm) from the model's bounding-sphere centre | non-zero |
| `parts` | One digit per parts-panel entry, in panel order, 1 = shown | differs from the panel's defaults |

Angles round to 0.1°, zoom and pan to 0.01; looking straight down or up, `az` is
written as 0, because roll carries the orientation there. A token that does not
parse is shown as the text it is rather than moving the camera somewhere surprising.
`parts` is positional, so a token carried to a revision whose panel has a different
number of entries keeps its camera and ignores the parts.

Nothing server-side knows about view references. They are ordinary comment text —
`sanitizeText` keeps every character they use — and are parsed where they are read:
by the viewer, and by the MCP server's `get_feedback` and `render_view`. The parser
and the camera maths are [viewer-app/viewref.js](viewer-app/viewref.js), with a
TypeScript copy at [tools/mcp/viewref.ts](tools/mcp/viewref.ts) for the server;
[test/viewref.test.ts](test/viewref.test.ts) runs one table through both, the way
the parts-panel pair below is pinned.

### Deep links and bare mode

Without the `@`, a reference is a share-URL fragment, and the viewer opens on it:

```
https://3d.zach.nz/towel-clip/3#view(az=-35,el=22,zoom=1.6)
```

**Copy view** in the toolbar copies exactly that for the current camera. The
address bar is never rewritten as the camera moves, so a link copied from it is the
one that was sent. The fragment survives the redirect from a bare `/<proj>` to the
latest revision.

`?bare=1` hides the title bar, revision pill, parts panel, navigation cube and
everything below the canvas, for screenshots. Anything driving the page can wait on
`document.documentElement.dataset.viewerState`: `loading`, then `ready` once the
model is framed, the parts panel built, the fragment applied and a frame drawn —
with `dataset.viewerView` saying which view was applied — or `error`, with the
reason in `#errorTitle`/`#errorText`. That is the contract `render_view` relies on.

## Revision numbering

Numbers come from `nextRev` and are **never reused** — not after a failed
publish, not after a delete. A recycled number would resurrect a stale model from
the 1-year immutable cache under a URL someone already has. Deleting revision 3
of 5 therefore leaves a gap, and the viewer's prev/next walks the manifest's
revision list rather than assuming `rev ± 1`.

## Publishing

```bash
tools/publish.sh model.glb --project towel-clip \
    --title "Towel clip" --notes "raised the clip angle 5°"
# … prints https://3d.zach.nz/towel-clip/4
```

`publish.sh` is a wrapper: the publish itself is
[tools/mcp/publish.ts](tools/mcp/publish.ts), which the MCP server below calls
in-process. One implementation of reserve → upload → wait → verify, rather than a
shell script and a server that have to agree — which is also why publishing needs
no `jq`, no `curl` and not even the AWS CLI. Credentials come from the AWS SDK's
provider chain (the same profiles, assumed roles and `aws sso login` cache the CLI
uses; only a profile *name* is ever configured) and the request is signed in
process.

It signs `POST /publish`, which reserves the next revision and returns a presigned
`PUT`; it uploads the file, polls `status/<proj>/<rev>.json`, checks that the
finished URL actually serves, and prints the URL as its only stdout line:

```bash
URL=$(tools/publish.sh model.glb --project towel-clip --quiet)
```

That last form is the integration point for a Notor workflow — run the script,
capture stdout.

Endpoints are read from `--api-url`/`--site-url`, then `THREED_API_URL`/
`THREED_SITE_URL`, then `cdk-outputs.json`. Deploy with
`--outputs-file cdk-outputs.json` and the flags become unnecessary.

A `.glb` that records where it was built from has that published with the revision
automatically — see [Recording where a model came from](#recording-where-a-model-came-from).
The `--source-*` flags (`--help` lists them) override what the file says, for an
export that carries nothing.

### Retrying without spending a revision

Numbers are never reused, so a retry is the one thing a publisher must not do
naïvely. Two mechanisms make it safe, and both are in `POST /publish` rather than
in the client, so every caller gets them:

- **Identical bytes are recognised.** Every publish declares a sha256 of the file.
  If it matches the *latest* ready revision, the API returns that revision and
  reserves nothing — so a retry after a lost response, or a re-run of the same
  workflow, is a no-op that prints the same URL. `--force` publishes anyway. Only
  the latest revision is compared: re-publishing the geometry of an older revision
  is a deliberate revert and deserves its own number.
- **A reserved revision can be finished.** When a publish dies after reserving —
  the upload failed, the processor rejected the file, the wait ran out —
  `--revision N` re-presigns an upload for that same number instead of taking a
  new one. The failure message names the number and the exact command. Refused
  once the revision is `ready`: its model is served with a one-year immutable
  cache, so replacing the bytes under a URL that has been shared would leave the
  CDN serving the old ones.

`contentHash` is an idempotency key, not an integrity check — the publisher hashes
the exact bytes it uploads, and TLS and S3's own checksums cover the transfer, so
nothing re-reads a 100 MB model to confirm it. It is kept in the private index
only; the public manifest still carries just what the viewer renders.

## Recording where a model came from

A revision can record the source state it was built from, so a reviewer looking at
revision 3 can answer "which commit produced this, and how do I rebuild it?". The
share page shows it under **Built from**, `list_revisions` and `get_publish_status`
report it, and `/admin` displays it.

It is entirely optional. Every revision published before this existed carries none,
a FreeCAD export carries none, and nothing fails without it.

### The contract

The producer writes this into the `.glb` itself, as `asset.extras.source`:

```json
{
  "asset": {
    "version": "2.0",
    "extras": {
      "source": {
        "schema": "3d-feedback/source@1",
        "repo": "3d-models",
        "cloneUrl": "https://git-codecommit.us-east-1.amazonaws.com/v1/repos/3d-models",
        "commit": "7dd5ecd0f3a1…",
        "ref": "main",
        "path": "models/cloth-basket-small",
        "build": "make cloth-basket-small",
        "recreate": "git clone <url> && cd 3d-models && git checkout 7dd5ecd && make cloth-basket-small"
      }
    }
  }
}
```

| Field | Type | Cap | | Meaning |
|---|---|---|---|---|
| `schema` | string | — | **required** | `"3d-feedback/source@1"`. In a `.glb` this is the discriminator, not decoration — see below. |
| `repo` | string | 100 | recommended | Repository identity as a short name (`3d-models`), not a URL. |
| `cloneUrl` | string | 400 | optional | Where to get it. Must be `https://`, `http://`, `ssh://`, `git://`, `codecommit::` or `user@host:path`. Omit when there is no URL a reader could use — a wrong one is worse than none. |
| `commit` | string | — | recommended | The exact commit: 40 (sha1) or 64 (sha256) lowercase hex. |
| `ref` | string | 200 | optional | Branch or tag built from. Not a substitute for `commit`; refs move. |
| `dirty` | boolean | — | optional | `true` when the working tree had uncommitted changes. Omit it otherwise — `false` is recorded as absent. |
| `tree` | string | — | **required when `dirty`** | git tree oid of what was actually built, as hex. |
| `path` | string | 200 | recommended | The model's directory in the repo. Repo-relative POSIX: no leading `/`, no `..`, no backslash. |
| `build` | string | 200 | recommended | The command that rebuilds it. Displayed, never executed. |
| `recreate` | string | 600 | recommended | One human-readable line telling a reviewer how to recreate this. **Worth more than the rest put together** — it is what actually gets read. Newlines allowed. |

Unknown keys are **dropped, not rejected**, so a producer can send a field this
deployment predates; `inspect_glb` names them, so a `commmit` typo is visible rather
than silent. A malformed value *is* rejected — a commit id that is not one, a path
that escapes the repository, a clone URL nobody could clone from — because it would
otherwise be rendered as though it were a fact. Every string is sanitized and capped
through the same `optionalText` a comment goes through: this lands in the public
manifest and on a public page, so it is treated as untrusted input.

Uncommitted work is a **flag plus a hash, never a diff**. The manifest is public and
a patch has no upper bound. Compute `tree` against a scratch index so the real one is
untouched:

```sh
export GIT_INDEX_FILE=$(mktemp -u); git read-tree HEAD; git add -A
TREE=$(git write-tree); unset GIT_INDEX_FILE
```

When the tree is clean, `tree` equals `git rev-parse HEAD^{tree}` and can be omitted.
`git add -A` respects `.gitignore`, so generated output stays out of it.

### The extras must be deterministic

**No build timestamp, no absolute path, no hostname, no username, no random id.**
Every value must be a function of the git state alone.

This is not tidiness. Rebuilding the same commit has to produce a byte-identical
`.glb`, because identical bytes are how a retry is recognised — the entire mechanism
in "Retrying without spending a revision" above. A timestamp in the extras makes
every rebuild a new file, so every retry burns a revision number that can never be
reused.

### Why it rides inside the file rather than as a publish argument

`POST /publish` does accept a `source` argument, and the MCP tools and CLI expose it,
but the file's own extras are the default and the argument is the override. The
reason is the dedupe:

- `findDuplicateRevision()` compares `contentHash` and nothing else, and the dedupe
  path deliberately applies neither title nor notes to a revision that already
  exists. As a **separate argument**, provenance inherits that: the same geometry
  rebuilt from a different commit dedupes to the old revision and the new commit is
  silently dropped.
- **Inside the file** the problem cannot arise. Different provenance is different
  bytes is a different hash, so a rebuild from a different commit is a genuinely new
  revision. The record also cannot drift from the model it describes, and it survives
  being downloaded.
- `inspect_glb` can then show it before anything is reserved.

The override keeps its inherited wrinkle, so the publish client says so at the moment
it is used: republishing identical bytes with a different `source` dedupes and drops
it. `--force` is the way out.

`schema` is required *in the file* for a related reason: `extras.source` is a
plausible name for another tool's data, and guessing at a foreign record would be
worse than reading none. On the wire it is optional — nobody typing
`--source-commit` is going to type a schema — and the server stamps the current
version.

### It cannot be edited after the fact

`/admin` shows provenance and does not let you change it, unlike notes and the title.
Provenance is a mechanical claim about bytes that are immutable, and its whole value
is that it cannot drift from them. A hand-typed commit id is an assertion nobody can
check against the model — worse than no provenance, because it looks authoritative.
Notes and titles stay editable because they are prose, meant to be revised. The
remedy for wrong provenance is a new revision, the same reasoning that makes a
published model immutable.

### What this is not

There is no source *download*. `3d-models` lives in CodeCommit in the same AWS
account as this deployment, and it cannot serve the reviewer: CodeCommit has no
anonymous read path at all — no public URL, no presigned object, no CloudFront
origin, every read SigV4 — and reviewers have no AWS account. Serving it would mean a
public unauthenticated route walking `GetFolder`/`GetBlob` in front of a private repo,
which would also die whenever the account moves off CodeCommit (it is closed to new
customers and in maintenance mode). A force-push or branch delete can orphan a
recorded commit too, so even the repo is not the durable store an immutable S3 object
is. So the provenance says precisely what produced the bytes and how to rebuild it,
and obtaining the repository is out of band for whoever has access. The model itself
*is* downloadable from the share page — that URL was always public.

## Exporting from FreeCAD

```python
# inside FreeCAD (this is what freecad-mcp's Python execution does)
exec(open('/Volumes/workplace/3d-feedback/tools/freecad_export_glb.py').read())
export_glb('/tmp/towel-clip.glb')
```

or headless: `freecadcmd tools/freecad_export_glb.py -- out.glb --fcstd part.FCStd`
(FreeCAD also tries to open `out.glb` as a document and prints an exception about
it — harmless).

It exports every visible top-level object that has faces, skipping things already
carried by a parent container and skipping datum/origin geometry, which is a
construction aid rather than a part. **Object labels become the node names in the
`.glb`, and those are exactly what the viewer's parts panel lists** — so renaming
a body in the model tree renames its checkbox.

Label a body `ref_Something` for geometry that is context rather than a part — the
glass panel, the cabinet door, the wall it screws to. It is still exported, but the
viewer lists it as "Something (reference)" with the checkbox off.

If curves look faceted, tighten the tessellation:
`export_glb(path, linear_deflection=0.05)`. The value is FreeCAD's
`ViewObject.Deviation` — a percentage of the object's size, default 0.5, lower is
finer — and `angular_deflection` is `ViewObject.AngularDeflection` in **degrees**
(default 28.5). Expect the file to grow: 0.5 → 0.01 was 2.2× the bytes on a
13-body assembly, which matters on a phone. The export prints the values it
actually applied, so "nothing changed" is visible rather than silent.

Console mode (`freecadcmd`) has no view provider, so it triangulates the shapes
itself at the equivalent quality and exports without per-face colours. That is
also why the MCP server below has two export tools: `export_glb` runs this
headless path unattended, while `gui_export_instructions` hands back the snippet
above for a harness that can drive an open FreeCAD and wants the colours.

`npm run test:freecad` runs [tools/freecad_selftest.py](tools/freecad_selftest.py)
against a document built in memory — nesting, origin planes, a hidden body, a
`PartDesign` datum and a `Base Plate.v2` label. It needs FreeCAD installed
(`FREECADCMD=` overrides the path) and is kept out of `npm test` for that reason.

Only `.glb` (glTF 2.0 binary) is accepted; the processor checks the magic bytes
and rejects `.gltf`, `.stl` and `.step` with a message saying so.

## MCP server

[tools/mcp/](tools/mcp/) is a stdio MCP server that hands the whole loop — FreeCAD
document → `.glb` → revision URL → the feedback that comes back — to another AI
harness, so it does not have to rediscover the parts that are not guessable: that
`freecadcmd` is not on PATH, that the exporter needs a `--` separator, that only
`.glb` is accepted, what `ref_` means, which AWS profile signs the publish, that
revision numbers are burned permanently even by a throwaway publish, or which of
the site's objects can be read without credentials.

The directory holds the publish client too, not just the server: `tools/publish.sh`
runs [cli.ts](tools/mcp/cli.ts) over the same code.

```bash
npm run mcp          # run it (stdio; a harness normally spawns this)
npm run mcp:smoke    # handshake + check_setup + inspect_glb + a site read, over real stdio
npm run mcp:check    # typecheck
```

Register it by pointing the harness at the same command:

```json
{
  "command": "npx",
  "args": ["ts-node", "--prefer-ts-exts", "--project",
           "/Volumes/workplace/3d-feedback/tools/mcp/tsconfig.json",
           "/Volumes/workplace/3d-feedback/tools/mcp/server.ts"],
  "env": {
    "THREED_AWS_PROFILE": "random",
    "THREED_DEFAULT_PROJECT": "towel-clip"
  }
}
```

Eleven tools. Six write or export; five only read, and those five need no
credentials at all — the manifests, comment threads and status objects they read
are the same public objects the viewer reads, straight off the distribution.
`render_view` additionally needs a Chrome or Chromium on the machine.

| Tool | Does |
|---|---|
| `check_setup` | Effective config (and which layer each value came from) plus a read-only health check: FreeCAD binary, resolved endpoints, whether the site answers, and whether the profile has live credentials **for the deployment's own account** — it compares `GetCallerIdentity` against the account in the `PublishRouteArn` output, because an ambient `AWS_PROFILE` pointing elsewhere otherwise shows up only as an opaque 403. Names the fix for each failure. |
| `export_glb` | Headless `freecadcmd` export of a **saved** `.FCStd`, then reports the parts panel it produced |
| `gui_export_instructions` | The `exec()` snippet to run in an already-open FreeCAD (freecad-mcp), which keeps per-face colours and exports the live document |
| `inspect_glb` | Local check: parts-panel prediction, `ref_` parts, triangle counts, the source provenance the file declares, would the processor accept it |
| `publish_model` | Publish an existing `.glb` as the next revision; returns the share URL. Identical bytes return the existing revision; `revision` finishes one that was already reserved |
| `convert_and_publish` | Export → inspect → publish in one call |
| `list_revisions` | What a reviewer can see: title, latest, every published revision with its notes, size, comment count, URL and the commit it was built from |
| `get_publish_status` | Whether a publish landed — `ready` with the URL and the commit, `error` with the processor's reason, or still `processing`. The tool for a publish whose wait timed out |
| `get_feedback` | The comments on one revision, or across the project, newest first, with any [view references](#view-references) parsed (`views`) and turned into deep links (`viewUrls`) |
| `verify_revision` | Fetch the share page and the model as a reviewer would: status, content type, immutable caching, and that the size served matches the manifest |
| `render_view` | A PNG of a revision from an exact view — a reference copied out of a comment, a share URL ending in one, or the numbers — so an agent can see what a reviewer saw. Loads the real share page with `?bare=1` in a headless local Chrome and waits for the viewer to report `ready` |

Editing, deleting and listing *every* project are deliberately absent: those routes
are Cognito-only (`/admin` and `/browse`), and a headless server cannot complete a
Google sign-in. Publishing works because `POST /publish` is SigV4, and the read tools work
because what they read is public — see the auth table above.

A `ready` status and a working URL are different claims, which is why
`verify_revision` exists and why publishing ends with it (`verifyAfterPublish`).
The status object is written by the processor from inside AWS; between it and a
reviewer sit the distribution, its origin access control, the certificate and DNS.
A failed check is reported loudly but does not turn a successful publish into an
error — the revision exists either way, and saying otherwise invites a second one.

The parts prediction in `inspect_glb` mirrors `viewer-app/viewer.js`, so it
answers "will the reviewer see the checkboxes I expect?" without a publish.
[test/mcp-glb.test.ts](test/mcp-glb.test.ts) pins the pair against the same sample
model the dev server uses, because two implementations of one rule drift.

`render_view` drives a browser that is already installed, through `puppeteer-core`,
rather than bundling Chromium (~170 MB on every `npm install`) or reimplementing the
viewer server-side — so the picture is exactly what the viewer draws. Each call
launches a separate headless instance with a throwaway profile and closes it
afterwards. It uses Chrome's default GPU path, which on a Mac is hardware WebGL
through Metal: forcing SwiftShader there crashed the browser.

### Configuration

Every knob has a `THREED_*` variable, because a harness's MCP `env` block is the
only configuration surface it offers. The long tail can go in a gitignored
`tools/mcp/config.json` instead ([config.example.json](tools/mcp/config.example.json)
lists them all). Precedence, reported per key by `check_setup`:

**per-call argument → `THREED_*` env → config file → `cdk-outputs.json` → default**

| Variable | File key | Default |
|---|---|---|
| `THREED_AWS_PROFILE` | `awsProfile` | `$AWS_PROFILE` |
| `THREED_AWS_REGION` | `awsRegion` | `$AWS_REGION`, else `us-east-1` |
| `THREED_API_URL` | `apiUrl` | `ApiUrl` from the outputs file |
| `THREED_SITE_URL` | `siteUrl` | `SiteUrl` from the outputs file |
| `THREED_OUTPUTS_FILE` | `outputsFile` | `cdk-outputs.json` |
| `THREED_CONFIG` | — | `tools/mcp/config.json` |
| `THREED_REPO_ROOT` | — | resolved from the server's own path |
| `THREED_EXPORT_SCRIPT` | `exportScript` | `tools/freecad_export_glb.py` |
| `THREED_FREECADCMD` | `freecadcmd` | PATH, then `/Applications/FreeCAD.app/…/freecadcmd` |
| `THREED_WORK_DIR` | `workDir` | `$TMPDIR/3d-feedback` |
| `THREED_DEFAULT_PROJECT` | `defaultProject` | none (then `project` is required) |
| `THREED_DEFAULT_LINEAR_DEFLECTION` | `defaultLinearDeflection` | FreeCAD's 0.5 |
| `THREED_DEFAULT_ANGULAR_DEFLECTION` | `defaultAngularDeflection` | FreeCAD's 28.5 |
| `THREED_FREECAD_TIMEOUT_SECONDS` | `freecadTimeoutSeconds` | 300 |
| `THREED_PUBLISH_TIMEOUT_SECONDS` | `publishTimeoutSeconds` | 120 (how long to wait for the processor) |
| `THREED_HTTP_TIMEOUT_SECONDS` | `httpTimeoutSeconds` | 30 (per request, not per publish) |
| `THREED_VERIFY_PUBLISH` | `verifyAfterPublish` | `true`; fetch the URL and the model after publishing |
| `THREED_MAX_MODEL_BYTES` | `maxModelBytes` | 100 MB (the Lambda's own cap) |
| `THREED_WARN_MODEL_BYTES` | `warnModelBytes` | 25 MB (advisory) |
| `THREED_ALLOWED_PATHS` | `allowedPaths` | anywhere; `:`-separated roots confine it |
| `THREED_ALLOW_PUBLISH` | `allowPublish` | `true`; `false` unregisters the publishing tools, leaving the read-only ones |
| `THREED_DRY_RUN` | `dryRun` | `false`; exports for real, reports the request it would send instead of sending it |
| `THREED_ENABLED_TOOLS` | `enabledTools` | all; a comma list narrows the surface |
| `THREED_LOG_LEVEL` | `logLevel` | `info` (stderr) |
| `THREED_LOG_FILE` | `logFile` | none |
| `THREED_CHROME_PATH` | `chromePath` | PATH (`google-chrome`, `chromium`…), then `/Applications/Google Chrome.app/…` and the usual Linux paths; `render_view` refuses without one |
| `THREED_RENDER_TIMEOUT_SECONDS` | `renderTimeoutSeconds` | 60 (page load, model download and first frame together) |

No credentials are configured here, only a profile *name*: the AWS SDK's provider
chain resolves it the way the CLI does, including the SSO cache that
`aws sso login` writes. An unknown key or an unparseable value stops the server
with a message rather than being silently ignored, and a key that used to exist
(`publishScript`) says what replaced it instead of appearing among the typos. The
exception is `cdk-outputs.json`, which is tolerated when broken (the export tools
do not need it) and reported by `check_setup`.

Because stdout carries JSON-RPC, every child process is captured rather than
inherited and all logging goes to stderr; `npm run mcp:smoke` fails if anything
else reaches stdout.

## Local development

```bash
npm install          # also vendors three.js into viewer-app/vendor/
npm run dev          # http://localhost:8080/sample/1
```

Also worth opening: `http://localhost:8080/sample/1#view(az=90,el=10,zoom=1.2,parts=111)`
(a deep link that also turns the reference wall on) and the same with `?bare=1`
before the `#`. The fixture thread on revision 1 carries two view references and a
malformed one that must stay plain text.

The dev server stands in for CloudFront, S3 and the API, and it routes URLs by
executing the **real** `lib/cloudfront-functions/*.js`, so a routing change is
exercised locally before it is deployed. It serves a three-part sample model from
`scripts/make-sample-glb.js` — one part is `ref_Wall Panel`, so the
reference-geometry behaviour is visible without FreeCAD — and `POST /comment`
appends to an in-memory thread.

three.js is self-hosted rather than loaded from a CDN, so a shared link has no
third-party dependency at view time. `scripts/vendor-three.js` (run on
`postinstall`) copies the modules out of `node_modules` and flattens their
relative imports into `viewer-app/vendor/`, which is gitignored — the pinned
version comes from `package.json`.

## Commands

```bash
npm install
npm run build      # tsc
npm test           # jest: stack assertions, handler units, edge functions, MCP units
npm run test:freecad  # exporter selection rules (needs FreeCAD installed)
npm run dev        # local preview server
npm run vendor     # re-copy three.js after changing its version
npm run mcp        # the MCP server (stdio)
npm run mcp:check  # typecheck it (node16 resolution; not covered by `build`)
npm run mcp:smoke  # exercise it over real stdio
npx cdk synth
npx cdk deploy --outputs-file cdk-outputs.json
```

## Configuration (CDK context)

Set in `cdk.json`, or override in a gitignored `config.local.json`:

| Key | Meaning |
|---|---|
| `threedHost:allowedEmails` | Comma-separated admin allowlist |
| `threedHost:viewerEmails` | Comma-separated read-only allowlist (blank ⇒ no readers) |
| `threedHost:hostedUiPrefix` | Cognito Hosted-UI domain prefix (globally unique) |
| `threedHost:domainName` | Custom domain (`3d.zach.nz`) |
| `threedHost:domainEnabled` | `true` once the DNS records below exist in the parent zone |
| `threedHost:googleClientId` | Google OAuth client id (blank ⇒ synth without Google) |
| `threedHost:googleClientSecret` | Google OAuth client secret |

With a blank Google client id the stack skips the Google IdP, and with
`domainEnabled` false it skips the certificate, so `synth` and the tests run with
no secrets and no DNS.

## Deploying

`3d.zach.nz` is served straight from the parent `zach.nz` zone — one hosted zone
for the whole domain, no delegated zone per app. That zone lives in a separate
`domains` account, and CloudFormation cannot write records into another account's
zone (nor can ACM's automatic DNS validation), so two records are created by
`tools/parent-dns.sh` instead: the A/AAAA alias to the distribution and the ACM
validation CNAME. Both are stable, so it is a one-time run — but the certificate
cannot be issued until the validation record exists, so the domain is switched on
in a second pass.

1. **First deploy**, without the domain:
   ```bash
   npx cdk bootstrap
   npx cdk deploy --outputs-file cdk-outputs.json
   ```
   Everything works on the CloudFront domain from the outputs.
2. **Google OAuth**: create an OAuth client in the Google Cloud Console with the
   `GoogleRedirectUri` output as its authorized redirect URI. Put the id, secret
   and your allowlist in `config.local.json`, then deploy again.
3. **Custom domain**: set `"threedHost:domainEnabled": "true"` and deploy. The
   stack requests the certificate and CloudFormation then waits on DNS
   validation — while it waits, write the records into the parent zone:
   ```bash
   tools/parent-dns.sh --parent-profile domains
   ```
   Validation completes, and `3d.zach.nz` is live once the distribution finishes
   updating. (Forget this step and the deploy eventually rolls back; write the
   records and re-run — `--dry-run` first shows the change batch.)
4. **Smoke test**:
   ```bash
   npm run sample-glb -- /tmp/sample.glb
   tools/publish.sh /tmp/sample.glb --project test-part --title "Test part"
   ```
   Open the URL on a phone and a desktop, toggle the parts, leave a comment, then
   check `/admin`.

## Layout

| Path | Purpose |
|---|---|
| `bin/threed-host.ts` | CDK app entry (pins us-east-1, loads `config.local.json`) |
| `lib/threed-host-stack.ts` | The single stack — all infrastructure |
| `lib/lambda/handler.ts` | Multi-action Lambda (router + S3 processor) |
| `lib/lambda/pre-signup.ts` | Cognito allowlist trigger |
| `lib/cloudfront-functions/` | Viewer-request URL rewriting |
| `viewer-app/` | Public viewer SPA (three.js, no build step) |
| `viewer-app/viewref.js` | View references: token grammar and camera maths, mirrored by `tools/mcp/viewref.ts` |
| `admin-app/` | Signed-in SPAs — `admin.html`, the read-only `browse.html`, `login.html` (Google PKCE, no build step) |
| `admin-app/cards.js` | Project/revision cards both pages render; `controls` adds the mutating buttons |
| `tools/publish.sh` | Publish a revision, print the share URL (a wrapper over `tools/mcp/cli.ts`) |
| `tools/parent-dns.sh` | The subdomain's records in the parent `zach.nz` zone |
| `tools/freecad_export_glb.py` | FreeCAD → `.glb` export |
| `tools/freecad_selftest.py` | Exporter selection rules, against a fixture document |
| `tools/mcp/` | stdio MCP server *and* the publish client both entry points share: export, inspect, publish, read back, render (`render.ts`) |
| `scripts/` | three.js vendoring, sample model, dev server, MCP stdio smoke test |
| `test/` | Stack assertions + handler, edge-function and MCP units |

## Known limits

- **100 MB** per model, enforced server-side. iOS Safari is the practical
  ceiling long before that — it kills the tab rather than degrading when GPU
  memory runs out, so keep exports lean (the viewer caps its pixel ratio at 2 to
  help). Draco compression is the obvious next step if models get heavy.
- One `.glb` per revision; no STEP/STL attachments, and no source archive. A revision
  can *name* the commit it was built from and how to rebuild it
  ([above](#recording-where-a-model-came-from)), but obtaining the repository is out
  of band — reviewers have no AWS account and CodeCommit has no anonymous read path.
- Provenance cannot be corrected after the fact, by anyone, deliberately; the fix is
  a new revision.
- `/comment` is public. Payload caps, a 200-comment ceiling per revision, route
  throttling and a check that the revision exists bound the damage; spam is
  cleaned up by deleting the revision or the project.
- Neither `/admin` nor `/browse` can be exercised locally past the sign-in —
  Cognito needs the deployed Hosted UI. `npm run dev` serves both pages and routes
  them through the real edge function, so a routing or rendering change is visible;
  the data behind them is not.
- Adding or removing a read-only account is a deploy: the allowlists are CDK
  context, which is what keeps one source of truth for who may sign in and what
  they may do.
- The MCP server publishes and reads, but cannot list *every* project, edit notes
  or delete anything: those routes need a Cognito JWT from a Google sign-in, which
  a headless server has no way to complete. Reading works only because the
  viewer's own objects are public, so every read starts from a slug you already
  know. Adding the rest would mean IAM-authorised variants of those routes in the
  stack.
- `render_view` needs a Chrome or Chromium on the machine running the MCP server,
  and takes a few seconds per image. On a machine with no GPU it falls back to
  software WebGL, which is slower and can differ slightly from what a reviewer sees.
- The navigation cube and view references assume the export's Z-up → Y-up mapping
  (FreeCAD's and `3d-models`'). A `.glb` authored Y-up natively would show "Top"
  on its front.
- Reads go through a 5-second CDN cache (10s max), so a comment or a manifest can
  lag by that much; CloudFront does not honour a `cache-control: no-cache` request
  header from the viewer. Publishing accounts for it in its polling deadline.
