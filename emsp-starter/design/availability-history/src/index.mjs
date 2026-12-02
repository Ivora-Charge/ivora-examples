// The page the owner opens first: what this is, then every screen and state.
import { logo, mockStrip } from "./parts.mjs";

const ABOUT = {
  price:
    "Ships first. The charger page says when the price is not the one this device saw last time, and a page lists the prices a connector has had. The app keeps the last visit on the device; the server keeps none.",
  charger:
    "Ships second. Typical busy hours by weekday on the charger page, and one line about this hour only when the history is strong enough to say it. Hours without enough history are hatched; a charger without enough shows nothing.",
  search:
    "Ships last. A signed-in driver may choose Likely free first. What is free now always counts before what is usual, and a place never moves past one that is clearly nearer. Signed out, the list is today's.",
  settings:
    "The operator's side: recording is off until an admin turns it on, each peer's permitted use (Drivers only by default), marking wider use with a name and a time, pull frequency, the size budget that pauses recording, and deleting a peer's history within a stated time.",
};

export function index(screens, brand) {
  const cards = screens
    .map(
      (s) => `
<li class="card">
  <h2><a href="${s.file}.html">${s.title}</a></h2>
  <p>${ABOUT[s.file]}</p>
  <p class="links small">${s.states.map(([id, label]) => `<a href="${s.file}.html#${id}">${label}</a>`).join("")}</p>
</li>`,
    )
    .join("");
  return {
    title: "All screens",
    body: `
${mockStrip("<span>Sample data. Nothing here is connected to a server.</span>")}
<main><div class="page">
  <header class="head"><h1>Availability and price history: mockups</h1>${logo(brand)}</header>
  <p class="muted">A design only: none of this is built. Four screens, each with its states in the dark strip at the top. Use Light and Dark there to switch theme. The brief, the decisions to make and the proposed builds are in this folder's README.</p>
  <ul class="stack">${cards}</ul>
</div></main>`,
  };
}
