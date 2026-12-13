# Demo Workspace scenario: Chainline

This scenario is the single story behind the website screenshots and the videos. It names the people, the Workspace, and everything inside it, so that the screenshots, the videos and the seed data all agree.

Use the names and text here exactly. When a video needs more than the screenshots show, add to this file first, then record.

**Status (2026-12-13):** the Workspace is seeded. Sprocket's replies are real Agent output, not scripted text, so they are longer and sharper than the drafts below. Where they differ, the Workspace is the source of truth, and the sections below say what Sprocket actually did.

## The premise

Chainline is a small neighbourhood bike repair shop. Customers book repairs by phone, and the phone rings all day before the spring rush. Two people at the shop are building a simple online booking page, with help from an Agent and a coding agent.

The story is ordinary on purpose. Anyone can follow it without knowing the domain.

## The cast

| Who | What they are | Installation | Role in the story |
|---|---|---|---|
| **Alice** | Person | Instance A (creates the Workspace) | Runs the shop's front desk. Owns the idea, writes the spec, shares the prototype. |
| **Bob** | Person | Instance B (invited by Alice) | The mechanic who codes. Builds the booking page with his coding agent. |
| **Sprocket** | Agent | Alice's Agent Package | Alice's Agent, with Alice as its Steward. Summarises, answers from the team's Documents, files Tickets, drafts the prototype. |
| **Bob's coding agent** | External tool (for example Claude Code) | Bob's External Gateway | Reads Tickets and Documents and updates them, acting as Bob. It never appears as its own member. |

## The Workspace

- **Name:** Chainline
- **Members:** Alice, Bob, and Sprocket (Alice's Agent).

### Conversations

| Channel | Purpose |
|---|---|
| `#booking` | Everything about the online booking page. Where the story starts. |
| `#shop-floor` | Day-to-day shop chatter. Gives the Channel list some life. |

The `#booking` thread for screenshot 2:

> **Alice:** Phones have rung non-stop since Monday, and nearly every call is someone booking a tune-up. Can we get online booking live before the spring rush?
>
> **Bob:** I'm in. Nothing fancy: pick a service, pick a drop-off slot, done.
>
> **Alice:** @Sprocket can you read the customer interview notes and suggest what a first version should include?
>
> **Sprocket:** From the eight interviews in *Customer interview notes*, a first version needs three things:
> - **Pick a service** from the price list. Tune-ups and flat fixes cover most requests.
> - **Pick a drop-off slot.** Six people asked for mornings before work.
> - **A confirmation** by email, with the price and the drop-off time.
>
> Three people asked about same-day repairs. That could be a later Ticket.

**What happened:** Sprocket's real reply is a full proposal: a short version, six things v1 needs, what's out of scope, and two decisions for the team (capacity per slot, and who owns the same-day promise). Alice closed the thread with "This is great, thanks. Four bikes per slot for now. I'll write up the spec and set up the Tickets."

Two or three short messages in `#shop-floor`, such as "The new brake pads arrived" and "Who's opening Saturday?", are enough.

### Documents

One Collection, **Booking app**, with three Documents:

1. **Customer interview notes.** Eight short entries, one per customer, such as "Priya, commutes daily: wants a 7:30 drop-off so she can walk to work." Three of the eight mention same-day repair. Six mention mornings.
2. **Service menu and prices.** A Markdown table:

   | Service | Price | Time |
   |---|---|---|
   | Flat fix | $15 | 30 min |
   | Brake adjustment | $25 | 45 min |
   | Gear tune | $35 | 1 hour |
   | Full tune-up | $65 | Same day if dropped off by 10am |
   | Wheel true | $30 | 45 min |

3. **Booking flow spec.** Alice's spec, with headings *Goal*, *Choosing a service*, *Drop-off slots*, *Confirmation* and *Not in v1*. The comment thread for screenshot 3 sits on the *Drop-off slots* paragraph:

> **Bob:** Should we allow same-day bookings, or only from tomorrow?
>
> **Alice:** @Sprocket did anyone in the interviews ask for same-day?
>
> **Sprocket:** Yes, three of the eight: Priya, Marcus and Lena. All three were happy to drop off before 10am. I suggest same-day bookings for drop-offs before 10am only. I've added a Ticket for it to *Online booking v1*.

**What happened:** Bob's comment quotes "Bookings open from tomorrow onwards." Sprocket answered that the three customers asked about same-day *turnaround*, not same-day *booking*, and offered to add a Turnaround paragraph. Alice replied: "@Sprocket good catch. Full tune-ups dropped off by 10am are ready the same day. Please add the Turnaround paragraph and file a Ticket for it under Online booking v1." Sprocket added a **Turnaround** section to the spec and filed the Ticket **State the same-day turnaround promise**.

### Backlog

**Epic: Online booking v1**

The Backlog's statuses are not ready, ready, in progress, done and cancelled. Assignees are set by hand in the app.

| Ticket | Assignee | Status | Notes |
|---|---|---|---|
| Publish the price list page | Alice | done | |
| Service picker | Bob | in progress | Bob's coding agent moved it here (screenshot 7). |
| Drop-off slot picker | Bob | ready | |
| Confirmation email | Bob | ready | |
| Write the booking page copy | Alice | not ready | Waiting on the confirmation email wording. |
| State the same-day turnaround promise | unassigned | ready | Filed by Sprocket from the spec comment thread. |

**Epic: Spring rush prep**, with two or three Tickets, "Order extra inner tubes" (Alice, done) and "Extend Saturday hours" (Alice, not ready). This gives the Backlog a second Epic, so it doesn't look staged.

### Exhibits

**Booking page prototype.** A single-page HTML prototype in the shop's style:

- a header with the name "Chainline Bike Repair"
- service cards with the prices above
- a row of days, then morning drop-off slots (7:30, 8:00, 8:30, 9:00, 9:30)
- a "Book drop-off" button and a short confirmation state

Sprocket drafted it from the spec, and Alice shared it as a **Snapshot** (people share Snapshots, Agents don't). The screenshot shows the Snapshot.

### Agent (Alice's)

- **Name:** Sprocket
- **Steward:** Alice
- Alice's chat with Sprocket holds the request that produced the prototype:

> **Alice:** Please draft a booking page prototype in Exhibits from the *Booking flow spec* and the price list.
>
> **Sprocket:** Done: *Booking page prototype* is in Exhibits as a Draft. It has the five services, morning slots from 7:30 to 9:30, and a confirmation step. Share a Snapshot when you're happy with it.

### External Gateway (Bob's)

- Enabled, with one token labelled **Claude Code on Bob's laptop**.
- Tools enabled: Backlog and Documents. Exhibits and Conversations stay off, so the screenshot shows that Bob chose what to allow.
- Done through the gateway, as Bob: the coding agent read *Service picker*, moved it to *in progress*, and added a short Document, **Booking page: build notes**, to the *Booking app* Collection.

## The order of events

This is the order things happen in the Workspace. The videos can follow it, and the seed should create things in this order, so that recent items and timestamps make sense.

1. Alice creates the Chainline Workspace and invites Bob. She sets up Sprocket.
2. Alice adds *Customer interview notes* and *Service menu and prices*.
3. The `#booking` thread happens. Sprocket proposes the scope.
4. Alice writes the *Booking flow spec*. Bob comments, Alice asks Sprocket, and Sprocket answers and files the same-day Ticket.
5. Alice creates the *Online booking v1* Epic and its Tickets (except Sprocket's one).
6. Alice asks Sprocket for the prototype, then shares it as a Snapshot.
7. Bob's coding agent picks up *Service picker* through the External Gateway and writes the build notes.

## The website screenshots

Seven frames, each captured in the light theme and then the dark theme without changing anything else. Files go in `site/tour/` as `NN-name-light.webp` and `NN-name-dark.webp`.

| # | File | Instance | Screen |
|---|---|---|---|
| 1 | `01-address` | Alice | The address bar open, showing recent items (the spec, the Epic, the prototype, `#booking`) and the Package list |
| 2 | `02-conversations` | Bob | `#booking`, showing the thread above |
| 3 | `03-documents` | Alice | *Booking flow spec*, with the comment thread open |
| 4 | `04-backlog` | Alice | The *Online booking v1* Epic |
| 5 | `05-agent` | Alice | Alice's request in Sprocket's chat, beside the Agent panel (status, model, Packages) |
| 6 | `06-exhibits` | Alice | The prototype Sprocket drafted, which Alice shared as a Snapshot |
| 7 | `07-gateway` | Bob | The External Gateway settings, with the token and enabled tools |

Frames 5 and 6 follow the story: Alice asks Sprocket for the prototype, then the tour shows what Sprocket built. To seed the Workspace again, or to recapture the frames, follow [`scripts/site-tour/README.md`](../scripts/site-tour/README.md).

## Open points

- The External Gateway page on the website shows a terminal session for a Workspace called "Studio North". Change it to Chainline and a Chainline Ticket so the site tells one story.
- The Agent page's screenshot slot can take frame 3 or frame 6.
