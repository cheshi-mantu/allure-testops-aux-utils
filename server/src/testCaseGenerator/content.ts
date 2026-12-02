/** Random, readable content for manual test cases. */

/** A small seeded random generator, so a sample and a test can be repeated. */
export function random(seed = Date.now()): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export type Rng = () => number;

export const pick = <T>(rng: Rng, list: readonly T[]): T => list[Math.floor(rng() * list.length)];
const between = (rng: Rng, min: number, max: number) => min + Math.floor(rng() * (max - min + 1));

const AREAS = ["Login", "Checkout", "Cart", "Search", "Profile", "Payments", "Orders", "Notifications", "Settings", "Reports", "Catalog", "Wishlist"];
const ACTORS = ["a guest", "a registered user", "an administrator", "a returning customer", "a support agent", "a new user"];
const ACTIONS = [
  "signs in with valid credentials",
  "resets a forgotten password",
  "adds an item to the cart",
  "removes an item from the cart",
  "applies a discount code",
  "pays with a saved card",
  "searches by a partial name",
  "filters the list by date",
  "sorts the list by price",
  "updates the profile photo",
  "changes the notification settings",
  "exports the report as CSV",
  "cancels an order",
  "opens the order history",
  "switches the interface language",
];
const OUTCOMES = [
  "the change is saved",
  "a confirmation message is shown",
  "the list is updated without reloading the page",
  "an error message explains what to fix",
  "the user stays on the same page",
  "the totals are recalculated",
  "an email is sent to the user",
  "the item appears in the list",
];
const PRECONDITIONS = [
  "The user is signed in",
  "The cart contains two items",
  "Test data is loaded from the staging fixture",
  "The browser cache is cleared",
  "The feature flag is enabled for the test account",
  "At least one order exists for the user",
  "The payment provider runs in test mode",
  "The user has the default language set to English",
];
const STEPS = [
  "Open the {area} page",
  "Click the main action button",
  "Fill in the form with valid data",
  "Leave the required field empty",
  "Submit the form",
  "Refresh the page",
  "Open the menu in the top right corner",
  "Select the first item in the list",
  "Enter a value longer than 255 characters",
  "Go back with the browser button",
  "Wait until the spinner disappears",
  "Check the counter next to the page title",
];
const CHECKS = [
  "The page opens without errors",
  "The form is shown with empty fields",
  "The button becomes active",
  "A validation message appears under the field",
  "The data is shown as entered",
  "The counter shows the new number",
  "Nothing changes on the page",
  "A toast message confirms the action",
];

const sentence = (s: string) => s.charAt(0).toUpperCase() + s.slice(1) + ".";

export interface ScenarioStep {
  type: "body";
  body: string;
  expectedResultSteps?: { type: "expected_body"; body: string }[];
}

export interface GeneratedContent {
  name: string;
  description: string;
  precondition: string;
  expectedResult: string;
  steps: ScenarioStep[];
}

/** One test case worth of text: name, description, precondition, steps with checks and an expected result. */
export function content(rng: Rng): GeneratedContent {
  const area = pick(rng, AREAS);
  const actor = pick(rng, ACTORS);
  const action = pick(rng, ACTIONS);
  const outcome = pick(rng, OUTCOMES);
  const steps: ScenarioStep[] = Array.from({ length: between(rng, 2, 6) }, () => {
    const step: ScenarioStep = { type: "body", body: pick(rng, STEPS).replace("{area}", area) };
    if (rng() < 0.6) step.expectedResultSteps = [{ type: "expected_body", body: pick(rng, CHECKS) }];
    return step;
  });
  return {
    name: `${area}: ${actor} ${action}`,
    description: [`Checks that ${actor} ${action} on the ${area} page and ${outcome}.`, `Generated for testing; the content is random.`].join("\n\n"),
    precondition: Array.from(new Set(Array.from({ length: between(rng, 1, 3) }, () => pick(rng, PRECONDITIONS))))
      .map((p) => `- ${p}`)
      .join("\n"),
    expectedResult: sentence(outcome),
    steps,
  };
}
