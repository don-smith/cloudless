# cloudless.team

The static website for Cloudless, served by GitHub Pages at <https://cloudless.team>.

- `index.html`: the home page.
- `agent/` and `external-gateway/`: the Agent and External Gateway pages.
- `styles.css` and `site.js`: shared by every page. `site.js` holds the light and dark theme toggle and the home page's screenshot tour.
- `tour/`: the home page's screenshot tour, one light and one dark image per screen (`NN-name-light` and `NN-name-dark`). The tour shows the image that matches the page's theme. The story behind the screens is in `docs/demo-workspace-scenario.md`, and `scripts/site-tour/` rebuilds the Workspace and the screenshots.
- `fonts/`: self-hosted Instrument Serif and Inter Tight, under the SIL Open Font License (see the `OFL-*.txt` files).

There is no build step. Open `index.html` in a browser to preview the site.

The `Pages` workflow (`.github/workflows/pages.yml`) publishes this folder when a change to it reaches `main`. The custom domain is set in the repository's Pages settings, so the folder needs no `CNAME` file.
