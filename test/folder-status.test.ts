import { expect, test } from "bun:test";
import { Option, Schema } from "effect";
import { rows } from "../src/database";
import { decodeFolderRows, folderSnapshotQuery, folderStatusUpdate, folderView } from "../src/folder-status";
import { d1, migratedDatabase } from "./d1";

const emptyDetails = Schema.encodeSync(Schema.Struct({
  detail: Schema.OptionFromNullOr(Schema.String),
  lastActivity: Schema.OptionFromNullOr(Schema.String),
  lastActivityAt: Schema.OptionFromNullOr(Schema.Number),
}))({ detail: Option.none(), lastActivity: Option.none(), lastActivityAt: Option.none() });
const invalidRecovery = Schema.encodeSync(Schema.Struct({ recovery: Schema.OptionFromNullOr(Schema.String) }))({ recovery: Option.none() });
const failed = { type: "status", folder: "/skills", state: "attention", detail: "Not syncing" };

test("old rows, reconnects, a daemon downgrade and recovery preserve folder identity and last activity", async () => {
  const db = migratedDatabase({
    maybeBefore: Option.some({
      migration: "0007_folder_recovery.sql",
      sql: `
        INSERT INTO machines (key, id, created_at) VALUES ('a', 'panda', 1), ('b', 'fox', 1);
        INSERT INTO folders (machine_key, path, enabled, detected_at, state, detail)
          VALUES ('a', '/skills', 1, 1, 'attention', 'Not syncing'), ('b', '/skills', 1, 1, 'idle', NULL);
      `,
    }),
  });
  const binding = d1(db);
  const read = async () => Option.getOrThrow(decodeFolderRows(await rows(binding, folderSnapshotQuery))).map(folderView);
  const send = async (message: unknown, now: number) => {
    const update = Option.getOrThrow(folderStatusUpdate({ machineKey: "a", message, now }));
    await rows(binding, update);
    return await read();
  };
  const idle = { path: "/skills", enabled: true, state: "idle", ...emptyDetails } as const;
  const legacy = { ...idle, state: "attention", detail: failed.detail } as const;
  expect(await read()).toEqual([legacy, idle]);
  const activity = { lastActivity: "pulled 1 file", lastActivityAt: 10 };
  const retry = { ...failed, recovery: "automatic" };
  const waiting = { ...legacy, ...activity, recovery: "automatic" } as const;
  expect(await send({ ...retry, activity: activity.lastActivity, machineKey: "b" }, 10)).toEqual([waiting, idle]);
  expect(await send(retry, 20)).toEqual([waiting, idle]);
  expect(await send({ ...failed, recovery: "manual" }, 30)).toEqual([{ ...waiting, recovery: "manual" }, idle]);
  expect(await send({ ...failed, recovery: "unknown" }, 40)).toEqual([{ ...waiting, recovery: "unknown" }, idle]);
  expect(await send(failed, 50)).toEqual([{ ...legacy, ...activity }, idle]);
  expect(await send(retry, 60)).toEqual([waiting, idle]);
  expect(await send({ type: "status", folder: "/skills", state: "idle" }, 70)).toEqual([{ ...idle, ...activity }, idle]);
  db.close();
});

test.each([
  { name: "an unknown recovery value", message: { ...failed, recovery: "later" } },
  { name: "a null recovery", message: { ...failed, ...invalidRecovery } },
  { name: "an idle retry", message: { ...failed, state: "idle", recovery: "automatic" } },
  { name: "an unsupported state", message: { ...failed, state: "retrying" } },
])("the hub ignores $name", ({ message }) => {
  expect(folderStatusUpdate({ machineKey: "a", message, now: 1 })).toEqual(Option.none());
});
