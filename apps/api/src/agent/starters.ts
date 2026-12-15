export function defaultStarters(orgName: string): string[] {
  const name = orgName.trim() || "this store";
  return [
    `What can ${name} help me with?`,
    "Where is my order?",
    `How do I contact ${name}?`,
  ];
}

export function readStarters(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => item !== "")
    .slice(0, 3);
}
