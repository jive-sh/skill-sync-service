import "./workflow-legend.css";

/** The same marks as the platform's activity view. Only fixed examples go in this template. */
const entries = [
  ['Start', 'A trigger starts a run. A scheduled scan is one trigger.', '<circle cx="68" cy="21" r="13"/>'],
  ['Code step', 'The program does the work. Pick takes the next comment from the queue.', '<rect x="15" y="3" width="106" height="36" rx="10"/><text x="29" y="20" style="font-size:17px">⚙</text><text x="72" y="26">Pick</text>'],
  ['Agent step', 'An agent does the work. Find lesson reads the comment and the plan.', '<rect x="15" y="3" width="106" height="36" rx="10"/><text x="68" y="26">Find lesson</text>'],
  ['Decision', 'One path continues. Pick can send a comment to Find lesson or straight to Hand over.', '<path d="M8 21H37 M37 21L53 5 69 21 53 37Z M69 21H84V7H121 M84 21V35H121"/><path class="tips" d="M121 7l-8 -4v8Z M121 35l-8 -4v8Z"/>'],
  ['Arrow and condition', 'Follow the arrow when its label applies. If the queue is empty, this run ends.', '<path d="M7 28H104"/><path class="tips" d="M104 28l-8 -4v8Z"/><text x="55" y="17">none left</text><circle cx="117" cy="28" r="10" stroke-width="3.5"/>'],
  ['Merge', 'Paths meet here. Hand over can receive the comment directly or after Find lesson.', '<path d="M9 7H41V21H54 M9 35H41V21 M54 21L70 5 86 21 70 37Z M86 21H125"/><path class="tips" d="M125 21l-8 -4v8Z"/>'],
  ['Subworkflow', 'Select a box marked + to see its steps. Find comments contains the Find step.', '<rect x="4" y="2" width="128" height="38" rx="10"/><text x="68" y="19">Find comments</text><rect x="62" y="24" width="12" height="12" rx="1"/><path d="M64 30H72M68 26V34"/>'],
  ['Handoff', 'Find comments can queue tasks for Deliver comments and Hand over feedback. The arrows show possible destinations.', '<rect x="4" y="6" width="50" height="30" rx="7"/><rect x="23" y="15" width="12" height="12" rx="1"/><path d="M25 21H33M29 17V25"/><path d="M54 21H80V8H125 M80 21V34H125"/><path class="tips" d="M125 8l-8 -4v8Z M125 34l-8 -4v8Z"/>'],
  ['End', 'The thick circle ends this run. Other workflows can keep running.', '<circle cx="68" cy="21" r="13" stroke-width="4"/>'],
] as const;

export function workflowLegend(): HTMLElement {
  const legend = document.createElement("details");
  legend.className = "workflow-legend";
  legend.innerHTML = '<summary>Diagram legend</summary><dl>' + entries.map(([name, meaning, symbol]) =>
    `<div><dt><svg viewBox="0 0 136 42" width="136" height="42" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" text-anchor="middle">${symbol}</svg><b>${name}</b></dt><dd>${meaning}</dd></div>`
  ).join("") + '</dl>';
  return legend;
}
