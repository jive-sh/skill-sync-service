import { expect, test } from "bun:test";
import { discordInviteLink } from "@jive-sh/skill-sync";
import { dashboardPage } from "../src/pages";

test("the dashboard requests Discord thread permissions without Manage Messages", async () => {
  const page = await dashboardPage("test").text();
  const invite = discordInviteLink("APPLICATION_ID");
  expect(page).toContain(JSON.stringify(invite));
  expect(new URL(invite).searchParams.get("permissions")).toBe("309237713984");
});
