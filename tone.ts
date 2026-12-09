// Status tones. Each one is a .jf-tone-* class in design-primitives.css that
// reads a theme token, so every theme (and the glass look) restyles it. Color
// carries meaning only: anything that isn't asking for attention stays muted.
export type Tone = "needs" | "running" | "failed" | "ready" | "merged" | "accent" | "muted" | "faint";

export const tone = (name: Tone): string => `jf-tone-${name}`;
