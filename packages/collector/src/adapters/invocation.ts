/**
 * Values adapters write into `*_invoked` event data. They follow the v2
 * payload examples (plural artifact kinds, "typed" and "tool" as sources).
 * The contracts keep these as strings until Freshworks confirms the full
 * lists, so the constants live with the adapters for now. Every adapter
 * imports them from here so the same invocation reads the same everywhere.
 */
export const ArtifactKind = { Command: 'commands', Agent: 'agents', Skill: 'skills' } as const;

export const InvocationSource = { Typed: 'typed', Tool: 'tool' } as const;
