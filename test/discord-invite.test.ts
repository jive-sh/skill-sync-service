import { expect, test } from "bun:test";
import { discordInviteLink } from "@jive-sh/skill-sync";
import { dashboardPage } from "../src/pages";

test("the dashboard requests Manage Threads without Manage Messages or Administrator", async () => {
  const page = await dashboardPage("test").text();
  const invite = discordInviteLink("APPLICATION_ID");
  expect(page).toContain(JSON.stringify(invite));
  expect(new URL(invite).searchParams.get("permissions")).toBe("326417583168");
});
