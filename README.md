# AI, Unboxed

Six short interactive missions about what AI can do, where it goes wrong, and how to use it well.

- One self-contained file: `index.html`. No libraries, fonts, CDNs or network calls. It also works offline, opened straight from disk.
- Nothing talks to an AI service. Recorded answers are stored in the page as data.
- Progress is kept in the browser (`localStorage`), with a progress code to move between devices.
- Optional sign-in: with a Cloudflare Worker deployed (see `worker/README.md`) and its address in `DATA.sync.url`, the page asks for one password when it opens and keeps progress on the server; a second password opens a read-only parent view at `#/parent`. If the server can't be reached, the page offers to continue without signing in. With the address empty, the page makes no network calls at all.
- Calm mode switches off all animation; the page also follows the system "reduce motion" setting.

## Editing

All content lives in the `DATA` object near the top of the `<script>` block in `index.html`: text pairs, word tables, recorded answers, cases, dilemmas and "try it yourself" prompts. The code below it only renders that data.

Glossary: `DATA.terms` lists the explained words. The first time one of them appears in a view it becomes tappable, and the full list is on the Words page. To explain a new word, add an entry there.

## Sources

Human passages in mission 1 are from public-domain books (Jerome, Twain, Wells, Grahame, Thoreau, Conan Doyle, London), named in the page after each pair. AI passages and recorded answers were written by an AI model.
