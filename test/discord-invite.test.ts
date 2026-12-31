import { expect, test } from "bun:test";
import { discordInviteLink } from "@jive-sh/skill-sync";
import { Option } from "effect";
import { dashboardPage } from "../src/pages";

test("the Discord invite adds only Attach Files to the existing server permissions", async () => {
  const page = await dashboardPage("test").text();
  const invite = discordInviteLink("APPLICATION_ID");
  expect(page).toContain(JSON.stringify(invite));
  const previous = 326417591360n;
  const attachFiles = 1n << 15n;
  expect(Option.fromNullOr(new URL(invite).searchParams.get("permissions"))).toEqual(Option.some(String(previous | attachFiles)));
});

test("Discord setup explains image replies and both management permissions", async () => {
  const page = await dashboardPage("test").text();
  expect(page).toContain("Attach Files for image replies");
  expect(page).toContain("Text replies work without it");
  expect(page).toContain("Manage Messages");
  expect(page).toContain("Manage Threads");
  expect(page).toContain("its own thread and the channel message that started it");
  expect(page).toContain("delete other people’s messages");
  expect(page).toContain("view private threads");
  expect(page).toContain("only in watched parent channels");
  expect(page).toContain("read and reply without either permission");
});
