import { expect, test } from "bun:test";
import { discordInviteLink } from "@jive-sh/skill-sync";
import { dashboardPage } from "../src/pages";

test("the Discord invite adds Manage Messages to the existing permissions without Administrator", async () => {
  const page = await dashboardPage("test").text();
  const invite = discordInviteLink("APPLICATION_ID");
  expect(page).toContain(JSON.stringify(invite));
  expect(new URL(invite).searchParams.get("permissions")).toBe("326417591360");
});

test("Discord setup explains both optional permissions and where to grant them", async () => {
  const page = await dashboardPage("test").text();
  expect(page).toContain("Manage Messages");
  expect(page).toContain("Manage Threads");
  expect(page).toContain("its own thread and the channel message that started it");
  expect(page).toContain("delete other people’s messages");
  expect(page).toContain("view private threads");
  expect(page).toContain("only in watched parent channels");
  expect(page).toContain("read and reply without either permission");
});
