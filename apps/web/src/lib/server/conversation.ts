/** AGT-25: the saved conversation a chat form names, when it is a well-formed id. */
export const conversationOf = (f: FormData): string | undefined => {
  const id = String(f.get("conversationId") ?? "");
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) ? id : undefined;
};
