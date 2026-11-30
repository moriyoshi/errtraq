/**
 * Material Symbols (Outlined, weight 400) by Google, Apache License 2.0
 * (https://github.com/google/material-design-icons). Inline paths from @material-symbols/svg-400
 * 0.27.0: no icon font, so the strict CSP needs no font or style source. Decorative only: the
 * control that holds one names itself (`aria-label`).
 */
const PATHS = {
  firstPage:
    "M240-240v-480h60v480h-60Zm447-3L453-477l234-234 43 43-191 191 191 191-43 43Z",
  arrowBack2:
    "M640-197 200-477l440-280v560Zm-60-280Zm0 171v-342L311-477l269 171Z",
  playArrow:
    "M320-203v-560l440 280-440 280Zm60-280Zm0 171 269-171-269-171v342Z",
  lastPage:
    "m272-245-43-43 192-192-192-192 43-43 235 235-235 235Zm388 5v-480h60v480h-60Z",
} as const;

export type IconName = keyof typeof PATHS;

export function Icon(props: { name: IconName }) {
  return (
    <svg class="icon" viewBox="0 -960 960 960" aria-hidden="true">
      <path d={PATHS[props.name]} />
    </svg>
  );
}
