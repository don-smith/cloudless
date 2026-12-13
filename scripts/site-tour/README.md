# Site tour: the Chainline demo and its screenshots

These scripts rebuild the screenshot tour at the top of the home page (`site/index.html`). The tour shows seven screens from one demo Workspace, **Chainline**, in both the light and the dark theme. Run them again after a UI change, such as a Backlog redesign, so the screenshots match the app.

The story behind the screens is in [`docs/demo-workspace-scenario.md`](../../docs/demo-workspace-scenario.md). The videos use the same Workspace.

| File | What it does |
|---|---|
| `seed` | Fills a fresh Chainline Workspace with the story, through Alice's and Bob's External Gateways. `seed --check` writes nothing; it tests both gateways. |
| `content/` | The Documents that `seed` writes. |
| `size-windows` | Sets the Alice and Bob windows to the capture size: 900 × 1032 points. |
| `cap` | Captures one window to `.captures/raw/<frame>-<theme>.png`. |
| `build` | Turns every raw capture into `site/tour/<frame>-<theme>.webp`. |
| `lib.sh`, `windows.swift` | Shared settings and the window lister. |

You need macOS, `jq`, `cdls`, ImageMagick (`magick`) and `cwebp`. `.captures/` is ignored by git.

## 1. Start two dev profiles

```sh
npm run dev -- alice
npm run dev:instance -- bob
```

Each profile has its own data under `.cloudless-dev/`, apart from your installed Cloudless. If your window manager tiles windows, make both windows float.

## 2. Set up the Workspace by hand

1. In Alice's window, create the **Chainline** Workspace and invite Bob. Accept the invitation in Bob's window.
2. In Alice's window, set up her Agent and name it **Sprocket**.
3. Install the External Gateway Package in both windows. Give each one a token, and enable Backlog, Conversations, Documents and Exhibits.

## 3. Create what the gateways can't

The gateways can write messages, Documents, comments and Tickets, but they can't create these. In Alice's window, create:

- the Channels `booking` and `shop-floor`
- the Collection **Booking app**
- the Epics **Online booking v1** and **Spring rush prep**

## 4. Seed the story

Tell `seed` how to reach each gateway. A gateway you set up with `cdls` uses its Workspace name. A manual token uses its port, which is shown in the gateway's Configuration, and a file that holds the token:

```sh
export ALICE_GATEWAY_PORT=59840 ALICE_GATEWAY_TOKEN_FILE=/path/to/alice.token
export BOB_WORKSPACE=Chainline
scripts/site-tour/seed --check
scripts/site-tour/seed
```

`seed` takes a few minutes, because it waits for each of Sprocket's replies, up to `SPROCKET_WAIT` seconds (300 by default). Sprocket's words come from a model, so they differ each time. Read its replies, and in the Workspace, before you capture.

## 5. Finish by hand

1. Assign the Tickets. Bob gets *Service picker*, *Drop-off slot picker* and *Confirmation email*. Alice gets the rest, except Sprocket's Ticket, which stays unassigned.
2. In Alice's Agent chat, ask: "Please draft a booking page prototype in Exhibits from the *Booking flow spec* and the price list." Then share Sprocket's Draft as a Snapshot.
3. In Bob's External Gateway, switch Conversations off, so frame 7 shows him choosing what to allow.

## 6. Capture

Size the windows, then capture each frame with a short name. Linking `cap` onto your `PATH` makes this quicker, for example `ln -s "$PWD/scripts/site-tour/cap" ~/.local/bin/cap-demo`.

```sh
scripts/site-tour/size-windows
```

The app in which you run these needs Screen Recording permission for `cap`, and Accessibility permission for `size-windows`.

Capture every frame in one theme, switch both windows to the other theme, then capture every frame again with the same scroll positions and panels. Capture frame 1 last in each pass, so the recent items match in both themes.

| Frame | Window | What to show | Command |
|---|---|---|---|
| 2 | Bob | `#booking`, scrolled so Alice's @Sprocket question is at the top | `cap 02-conversations <theme> bob` |
| 3 | Alice | *Booking flow spec*, with the Collections sidebar collapsed, the comments open and Bob's comment at the top | `cap 03-documents <theme>` |
| 4 | Alice | Sprocket's Ticket, with the Epics panel collapsed | `cap 04-backlog <theme>` |
| 5 | Alice | The Agent chat, scrolled to the top of Alice's request, with the Agent panel open | `cap 05-agent <theme>` |
| 6 | Alice | The prototype, with Revision 1 selected, so the header says "Edited by Sprocket (Agent)" | `cap 06-exhibits <theme>` |
| 7 | Bob | External Gateway › Configuration, scrolled to the top, with no notices showing | `cap 07-gateway <theme> bob` |
| 1 | Alice | From the Agent page: run the command, then open the address bar within 6 seconds | `cap 01-address <theme> alice 6` |

## 7. Build

```sh
scripts/site-tour/build
```

Open `site/index.html` to check the tour. If a frame's story changes, update its caption, its `alt` text and its dot label in `site/index.html`.
