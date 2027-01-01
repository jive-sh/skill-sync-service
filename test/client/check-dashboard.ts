import { Effect } from "effect";
import type { Page } from "playwright-core";

// The caller owns the browser and supplies an already opened dashboard. Keep Playwright's
// errors private because they can include the rendered DOM, request URLs and account data.
export const checkDashboard = Effect.fn(function* (page: Page) {
  const tabs = [
    { name: "Accounts", ready: ["#accounts tr.account, #accounts > .empty"] },
    { name: "Skills & computers", ready: ["#skills > .card, #skills > .empty", "#machines > .machine, #machines > .empty"] },
    {
      name: "Skill refinement",
      ready: ['#refinement > .machine .head, #refinement > .empty:text-is("No computer has reported its skill refinement workflow yet.")'],
    },
    {
      name: "Workflows",
      ready: [
        "#workflows .workflow-filters",
        [
          "#workflows .canvas .stage > .flow",
          '#workflows > [role="status"]:text-is("No computers available.")',
          '#workflows > [role="status"]:text-is("This computer is offline.")',
          '#workflows > [role="status"]:text-is("This computer has no workflows.")',
          '#workflows > [role="status"]:text("hasn’t reported its workflows yet")',
        ].join(", "),
      ],
    },
  ];
  for (const tab of tabs) {
    const healthy = yield* Effect.tryPromise({
      try: async () => {
        await page.getByRole("tab", { name: tab.name, exact: true }).click();
        await page.getByRole("tab", { name: tab.name, exact: true, selected: true }).waitFor();
        for (const selector of tab.ready) await page.locator(selector).first().waitFor();
        return (await page.pageErrors()).length === 0;
      },
      catch: () => `Dashboard failed to render ${tab.name}.`,
    });
    if (!healthy) return yield* Effect.fail(`Dashboard script failed on ${tab.name}.`);
  }
});
