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
