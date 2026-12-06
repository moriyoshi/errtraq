import * as Sentry from "@sentry/browser";
// The original mascot from the brand artwork (the UI's sign-in page uses the later "mascot2" design).
import mascot from "../../../assets/mascot.svg";
// The later design, cheerful: for deploys.
import mascot2 from "../../../assets/mascot2.svg";
import { demoHost, installFetchShim } from "../src/shim";
import "./shop.css";

interface Product {
  sku: string;
  name: string;
  /** Shown before "Add to cart". */
  emoji: string;
  price?: number;
}

/** The catalogue. The bug of release 1.0.0: one product has no price, and checkout assumes it has. */
const PRODUCTS: Product[] = [
  { sku: "TEA-01", name: "Sencha tea", emoji: "🍵", price: 12.5 },
  { sku: "MUG-07", name: "Enamel mug", emoji: "☕", price: 9 },
  { sku: "KET-03", name: "Cast-iron kettle", emoji: "🫖", price: 64 },
  { sku: "GFT-00", name: "Gift card", emoji: "🎁" },
];

const BROKEN_RELEASE = "shop@1.0.0";
const FIXED_RELEASE = "shop@1.0.1";

const $ = <T extends HTMLElement>(id: string) =>
  document.getElementById(id) as T;
const cart: Product[] = [];
let release = BROKEN_RELEASE;
let fixed = false;

const host = demoHost();
if (!host) $("standalone").hidden = false;

/** Sets a button's label after a decorative emoji that screen readers skip. */
function setLabel(button: HTMLButtonElement, emoji: string, text: string) {
  const icon = document.createElement("span");
  icon.setAttribute("aria-hidden", "true");
  icon.textContent = emoji;
  button.replaceChildren(icon, ` ${text}`);
}

type ToastKind = "error" | "warning" | "info";

const TOAST_MS = 5000;
const MAX_TOASTS = 4;

/**
 * Shows a toast rising from the bottom. A repeat of a toast still on screen bumps its counter
 * instead of stacking (the burst button sends 30 identical errors).
 */
function toast(
  kind: ToastKind,
  message: string,
  note?: string,
  illustration: string = mascot,
) {
  const stack = $("toasts");
  const key = `${kind}\n${message}\n${note ?? ""}`;
  let item = [...stack.children].find(
    (child): child is HTMLElement =>
      child instanceof HTMLElement &&
      child.dataset.key === key &&
      !child.classList.contains("leaving"),
  );
  if (item) {
    const count = Number(item.dataset.count ?? "1") + 1;
    item.dataset.count = String(count);
    const badge = item.querySelector(".toast-count");
    if (badge) badge.textContent = `×${count}`;
  } else {
    item = document.createElement("div");
    item.className = `toast ${kind}`;
    item.dataset.key = key;
    const face = document.createElement("img");
    face.className = "toast-mascot";
    face.src = illustration;
    face.alt = "";
    const body = document.createElement("div");
    body.className = "toast-body";
    const text = document.createElement("p");
    text.className = "toast-message";
    text.textContent = message;
    const badge = document.createElement("span");
    badge.className = "toast-count";
    body.append(badge, text);
    if (note) {
      const small = document.createElement("p");
      small.className = "toast-note";
      small.textContent = note;
      body.append(small);
    }
    item.append(face, body);
    stack.append(item);
    const live = [...stack.children].filter(
      (child) => !child.classList.contains("leaving"),
    );
    for (const old of live.slice(0, Math.max(0, live.length - MAX_TOASTS)))
      dismiss(old as HTMLElement);
  }
  const target = item;
  window.clearTimeout(Number(target.dataset.timer));
  target.dataset.timer = String(
    window.setTimeout(() => dismiss(target), TOAST_MS),
  );
}

function dismiss(item: HTMLElement) {
  if (item.classList.contains("leaving")) return;
  window.clearTimeout(Number(item.dataset.timer));
  item.classList.add("leaving");
  // Removed when the exit transition ends; at once when motion is reduced (no transition runs).
  item.addEventListener("transitionend", () => item.remove(), { once: true });
  window.setTimeout(() => item.remove(), 400);
}

if (host) {
  // The Sentry transport looks for a pristine `fetch` of its own unless it is handed one: give it
  // the shimmed fetch, which reaches the in-page backend.
  const sendFetch = installFetchShim(host);
  Sentry.init({
    dsn: host.dsn,
    release,
    environment: "demo",
    transport: (options) => Sentry.makeFetchTransport(options, sendFetch),
    // The burst button sends identical errors on purpose.
    integrations: (defaults) =>
      defaults.filter((integration) => integration.name !== "Dedupe"),
    maxBreadcrumbs: 50,
  });
  Sentry.setUser({ id: "u_1042", email: "ada@example.com", username: "ada" });
  Sentry.setTag("tenant", "eu-west");
  Sentry.getClient()?.on("afterSendEvent", (event, response) => {
    const first = event.exception?.values?.[0];
    const what = first
      ? first.type
        ? `${first.type}: ${first.value}`
        : (first.value ?? "error")
      : (event.message ?? "event");
    const status = response?.statusCode;
    const note =
      status === undefined
        ? "Not delivered to Errtraq"
        : status >= 400
          ? `Errtraq answered ${status}`
          : "Sent to Errtraq";
    const kind: ToastKind =
      event.level === "warning"
        ? "warning"
        : event.level === "info" || event.level === "log"
          ? "info"
          : "error";
    toast(kind, what, note);
  });
}

function refresh() {
  $("release").textContent = `release ${release}`;
  $("environment").textContent = "environment demo";
  $("cart-count").textContent =
    `${cart.length} item${cart.length === 1 ? "" : "s"}`;
  const deploy = $<HTMLButtonElement>("deploy");
  if (fixed) setLabel(deploy, "⏪", `Roll back to ${BROKEN_RELEASE}`);
  else setLabel(deploy, "🚀", `Fix and redeploy (${FIXED_RELEASE})`);
  $("deploy-hint").textContent = fixed
    ? "Checkout works again. Rolling back brings the TypeError back: a resolved issue regresses."
    : "Resolve the checkout issue in Errtraq, redeploy with the fix, then roll back to see it regress.";
}

function renderProducts() {
  const list = $("product-list");
  for (const product of PRODUCTS) {
    const li = document.createElement("li");
    const name = document.createElement("strong");
    name.textContent = product.name;
    const price = document.createElement("span");
    price.className = "price";
    price.textContent =
      product.price === undefined
        ? product.sku
        : `${product.sku} · $${product.price}`;
    const add = document.createElement("button");
    add.type = "button";
    setLabel(add, product.emoji, "Add to cart");
    add.addEventListener("click", () => {
      cart.push(product);
      Sentry.addBreadcrumb({
        category: "cart",
        message: `Added ${product.sku}`,
        level: "info",
      });
      refresh();
    });
    li.append(name, price, add);
    list.append(li);
  }
}

/** Release 1.0.0: assumes every product has a price. */
function orderTotal(items: Product[]): string {
  const lines = items.map((item) => (item.price as number).toFixed(2));
  return lines.reduce((sum, line) => sum + Number(line), 0).toFixed(2);
}

function checkout() {
  const result = $("checkout-result");
  result.className = "result";
  try {
    if (!cart.length) throw new RangeError("The cart is empty");
    const total = fixed
      ? cart.reduce((sum, item) => sum + (item.price ?? 0), 0).toFixed(2)
      : orderTotal(cart);
    result.textContent = `Order placed: $${total}`;
  } catch (error) {
    result.className = "result error";
    result.textContent = "Checkout failed. The error was reported.";
    Sentry.captureException(error);
  }
}

function typeErrorInCheckout() {
  // Always the failing path of release 1.0.0, whatever is in the cart.
  Sentry.addBreadcrumb({
    category: "cart",
    message: "Added GFT-00",
    level: "info",
  });
  const result = $("checkout-result");
  try {
    if (fixed) {
      result.textContent = `Release ${release} has the fix: checkout works.`;
      return;
    }
    orderTotal([...cart, PRODUCTS[3] as Product]);
  } catch (error) {
    result.className = "result error";
    result.textContent = "Checkout failed. The error was reported.";
    Sentry.captureException(error);
  }
}

function deploy() {
  fixed = !fixed;
  release = fixed ? FIXED_RELEASE : BROKEN_RELEASE;
  const client = Sentry.getClient();
  if (client) client.getOptions().release = release;
  Sentry.setTag("deployed", new Date().toISOString());
  toast("info", `Deployed ${release}`, undefined, mascot2);
  refresh();
}

const actions: Record<string, () => void | Promise<void>> = {
  "type-error": typeErrorInCheckout,
  rejection() {
    // Nobody catches it: the SDK's global handler reports it.
    void Promise.reject(new Error("Payment gateway timed out after 30s"));
  },
  async fetch() {
    const url = `${host?.baseUrl ?? ""}/api/1/shop/inventory/`;
    const response = await fetch(url);
    if (!response.ok) {
      const error = new Error(
        `GET /api/1/shop/inventory/ failed: ${response.status}`,
      );
      error.name = "FetchError";
      Sentry.captureException(error);
    }
  },
  message() {
    Sentry.captureMessage("Low stock for TEA-01 (3 left)", "warning");
  },
  burst() {
    for (let n = 1; n <= 30; n++)
      Sentry.withScope((scope) => {
        scope.setExtra("attempt", n);
        Sentry.captureException(
          new Error("Inventory sync failed for warehouse eu-1"),
        );
      });
  },
  deploy,
};

renderProducts();
refresh();
$("checkout").addEventListener("click", checkout);
for (const button of document.querySelectorAll<HTMLButtonElement>(
  "[data-action]",
))
  button.addEventListener("click", () => {
    void actions[button.dataset.action ?? ""]?.();
  });
