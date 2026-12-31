import { z } from "zod";

// Only declaration metadata crosses the dashboard boundary. The hub also limits the whole
// catalogue to 64 KiB. Never accept XML, markup, task data or a source URL from a computer.
const name = z.string().min(1).max(256);
const graph = z
  .strictObject({
    name,
    description: z.string(),
    steps: z
      .array(
        z.strictObject({
          name,
          description: z.string(),
          kind: z.enum(["agentic", "code"]),
          workflow: name.nullable(),
        }),
      )
      .max(256),
    edges: z.array(z.strictObject({ from: name, to: name, when: z.string() })).max(1024),
  })
  .refine(({ steps, edges }) => {
    const names = new Set(steps.map((step) => step.name));
    return (
      names.size === steps.length &&
      !["run starts", "run ends", "a step fails"].some((key) => names.has(key)) &&
      edges.every(({ from, to }) => (names.has(from) || from === "run starts" || from === "a step fails") && (names.has(to) || to === "run ends"))
    );
  });
export const workflowGraphs = z
  .array(graph)
  .max(256)
  .refine((graphs) => new Set(graphs.map((g) => g.name)).size === graphs.length);
export type WorkflowGraph = z.infer<typeof graph>;
