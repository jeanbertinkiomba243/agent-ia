// Documents (PDF ou texte) envoyés par l'administrateur : catalogue, tarifs, FAQ...
import { extractText, getDocumentProxy } from "unpdf";
import { db, save, cryptoId } from "./db.js";

const MAX_CHARS = 60000;

export async function addDocument({ name, mime, contentBase64, text }) {
  let content = text ?? "";
  if (contentBase64) {
    const buf = Buffer.from(contentBase64, "base64");
    const isPdf = (mime || "").includes("pdf") || /\.pdf$/i.test(name || "") || buf.subarray(0, 5).toString() === "%PDF-";
    if (isPdf) {
      const pdf = await getDocumentProxy(new Uint8Array(buf));
      const { text: t } = await extractText(pdf, { mergePages: true });
      content = Array.isArray(t) ? t.join("\n") : t;
    } else {
      content = buf.toString("utf8");
    }
  }
  content = String(content).replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
  if (!content) throw new Error("Aucun texte lisible dans ce document (un PDF scanné en image ne peut pas être lu).");
  const doc = {
    id: cryptoId(),
    name: String(name || "Document").slice(0, 200),
    text: content.slice(0, MAX_CHARS),
    truncated: content.length > MAX_CHARS,
    enabled: true,
    createdAt: Date.now(),
  };
  db().documents.push(doc);
  await save("documents");
  return doc;
}

export function documentsForPrompt() {
  const list = (db().documents || []).filter((d) => d.enabled !== false && d.text);
  return list.map((d) => `## ${d.name}\n${d.text}`).join("\n\n");
}
