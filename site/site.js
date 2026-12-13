{
  const root = document.documentElement;
  const button = document.getElementById("theme");
  const sun = '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><circle cx="10" cy="10" r="3.6"/><path d="M10 1.8v2M10 16.2v2M1.8 10h2M16.2 10h2M4.2 4.2l1.4 1.4M14.4 14.4l1.4 1.4M4.2 15.8l1.4-1.4M14.4 5.6l1.4-1.4"/></svg>';
  const moon = '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" aria-hidden="true"><path d="M16.5 12.4A7 7 0 0 1 7.6 3.5a7 7 0 1 0 8.9 8.9z"/></svg>';
  const current = () => root.dataset.theme || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
  const show = () => {
    const dark = current() === "dark";
    button.innerHTML = dark ? sun : moon;
    button.setAttribute("aria-label", dark ? "Switch to the light theme" : "Switch to the dark theme");
    button.title = button.getAttribute("aria-label");
  };
  if (button) {
    button.addEventListener("click", () => {
      const next = current() === "dark" ? "light" : "dark";
      root.dataset.theme = next;
      try { localStorage.setItem("cl-theme", next); } catch (e) {}
      show();
    });
    show();
  }
}

{
  // The hero tour: rotates through app screenshots, pausing while hovered,
  // while keyboard focus is inside, while the tab is hidden, or when stopped.
  // The active dot's fill animation is the timer: its end moves to the next screen.
  const tour = document.querySelector(".tour");
  if (tour) {
    const slides = [...tour.querySelectorAll(".slide")];
    const dots = [...tour.querySelectorAll(".dots button")];
    const caption = tour.querySelector(".tour-cap");
    const play = tour.querySelector(".tour-play");
    const playIcon = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2.5v11l9.5-5.5z" fill="currentColor"/></svg>';
    const pauseIcon = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2.5h3v11H4zM9 2.5h3v11H9z" fill="currentColor"/></svg>';
    let at = 0;
    let stopped = matchMedia("(prefers-reduced-motion: reduce)").matches;
    let hovered = false;
    let focused = false;

    const load = (i) => slides[i].querySelectorAll("img[data-src]").forEach((img) => {
      img.src = img.dataset.src;
      img.removeAttribute("data-src");
    });
    const sync = () => {
      const paused = stopped || hovered || focused || document.hidden;
      tour.toggleAttribute("data-paused", paused);
      caption.setAttribute("aria-live", paused ? "polite" : "off");
      play.innerHTML = stopped ? playIcon : pauseIcon;
      play.setAttribute("aria-label", stopped ? "Play the tour" : "Pause the tour");
      play.title = play.getAttribute("aria-label");
    };
    const show = (i) => {
      at = (i + slides.length) % slides.length;
      load(at);
      load((at + 1) % slides.length);
      slides.forEach((slide, k) => {
        const on = k === at;
        slide.classList.toggle("on", on);
        slide.inert = !on;
        if (on) slide.removeAttribute("aria-hidden");
        else slide.setAttribute("aria-hidden", "true");
      });
      dots.forEach((dot, k) => {
        if (k === at) dot.setAttribute("aria-current", "true");
        else dot.removeAttribute("aria-current");
      });
      caption.textContent = slides[at].dataset.caption;
    };

    tour.addEventListener("animationend", (event) => {
      if (event.animationName === "tour") show(at + 1);
    });
    dots.forEach((dot, k) => dot.addEventListener("click", () => show(k)));
    tour.querySelector(".dots").addEventListener("keydown", (event) => {
      const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
      if (!step) return;
      event.preventDefault();
      show(at + step);
      dots[at].focus();
    });
    play.addEventListener("click", () => { stopped = !stopped; sync(); });
    tour.addEventListener("mouseenter", () => { hovered = true; sync(); });
    tour.addEventListener("mouseleave", () => { hovered = false; sync(); });
    // Only keyboard focus holds the tour; a mouse click on a dot should not stop it for good.
    tour.addEventListener("focusin", () => { focused = tour.querySelector(":focus-visible") !== null; sync(); });
    tour.addEventListener("focusout", (event) => { if (!tour.contains(event.relatedTarget)) { focused = false; sync(); } });
    document.addEventListener("visibilitychange", sync);

    tour.classList.add("js");
    load(1);
    sync();
  }
}
