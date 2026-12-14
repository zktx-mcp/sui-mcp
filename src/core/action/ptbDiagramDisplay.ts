// One display rule for every PTB diagram the Review and Receipt cards show,
// whether it was generated in this run or read back from a stored or restored
// record. Stored diagram text stays exactly as the renderer produced it; this
// rule is applied only where the text is presented.
//
// An `ImmOrOwnedObject` input names an owned or immutable object by version.
// It does not show who owns it, so the renderer's "Owned" label is presented
// with the same neutral wording as the receipt's input list.
export function neutralObjectInputLabels(mermaid: string): string {
  return mermaid.replaceAll("Object (Owned)", "Object (Owned or immutable)");
}

export function presentedPtbMermaid(mermaid: { text: string; namedText: string }): { text: string; namedText: string } {
  return { text: neutralObjectInputLabels(mermaid.text), namedText: neutralObjectInputLabels(mermaid.namedText) };
}
