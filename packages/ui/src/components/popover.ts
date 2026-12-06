/**
 * Places a calendar popover under its anchor, left edges aligned; moved left to stay inside the
 * window, and above the anchor when there is no room below and the room above holds it (else
 * it stays below, where the page can scroll to it).
 */
export function placePopover(popover: HTMLElement, anchor: HTMLElement): void {
  popover.style.left = "0px";
  popover.classList.remove("above");
  const box = popover.getBoundingClientRect();
  const field = anchor.getBoundingClientRect();
  const margin = 8;
  const width = document.documentElement.clientWidth;
  const shift = Math.min(0, width - margin - box.right);
  popover.style.left = `${Math.max(shift, margin - field.left)}px`;
  const room = window.innerHeight - field.bottom;
  popover.classList.toggle(
    "above",
    box.height + margin > room &&
      field.top > room &&
      field.top >= box.height + margin,
  );
}

/**
 * Gives `el` the focus and keeps it there against a late re-render: applying a picked range
 * navigates, and when the page re-renders after the focus has moved (a slow device), the browser
 * drops the focus of an element its framework moved in the DOM. For a second, a focus lost to no
 * element (not to another control) goes back to `el`; any key or press ends the hold.
 */
export function holdFocus(el: HTMLElement, ms = 1500): void {
  el.focus();
  const stop = () => {
    clearTimeout(timer);
    el.removeEventListener("focusout", lost);
    document.removeEventListener("pointerdown", stop, true);
    document.removeEventListener("keydown", stop, true);
  };
  const lost = (e: FocusEvent) => {
    if (e.relatedTarget) return stop();
    requestAnimationFrame(() => {
      if (el.isConnected && !el.matches(":focus")) el.focus();
    });
  };
  const timer = setTimeout(stop, ms);
  el.addEventListener("focusout", lost);
  document.addEventListener("pointerdown", stop, true);
  document.addEventListener("keydown", stop, true);
}
