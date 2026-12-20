// Lecture des webhooks Whapi.Cloud et Evolution API.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as whapi from "../src/wa/whapi.js";
import * as evolution from "../src/wa/evolution.js";

test("Whapi : texte, vocal, photo, messages envoyés, groupes", () => {
  const items = whapi.parse({
    messages: [
      { id: "a", from_me: false, type: "text", chat_id: "243812345678@s.whatsapp.net", text: { body: "Bonjour" }, from: "243812345678", from_name: "Marie" },
      { id: "b", from_me: false, type: "voice", chat_id: "243812345678@s.whatsapp.net", voice: { id: "oga-1", mime_type: "audio/ogg; codecs=opus", link: "https://s3.example/v.oga" }, from_name: "Marie" },
      { id: "c", from_me: false, type: "image", chat_id: "243812345678@s.whatsapp.net", image: { id: "jpg-1", mime_type: "image/jpeg", caption: "Ce modèle ?" } },
      { id: "d", from_me: true, source: "api", type: "text", chat_id: "243812345678@s.whatsapp.net", text: { body: "Réponse de l'agent" } },
      { id: "e", from_me: true, source: "mobile", type: "text", chat_id: "243812345678@s.whatsapp.net", text: { body: "Je m'en occupe" } },
      { id: "f", from_me: false, type: "text", chat_id: "1203630@g.us", text: { body: "groupe" } },
    ],
    event: { type: "messages", event: "post" },
  });
  assert.deepEqual(items.map((i) => [i.id, i.kind || "text", i.phone]), [
    ["a", "text", "243812345678"], ["b", "audio", "243812345678"], ["c", "image", "243812345678"], ["e", "echo", "243812345678"],
  ]);
  assert.equal(items[0].name, "Marie");
  assert.equal(items[0].text, "Bonjour");
  assert.equal(items[1].mediaUrl, "https://s3.example/v.oga");
  assert.equal(items[1].provider, "whapi");
  assert.equal(items[2].whapiMediaId, "jpg-1");
  assert.equal(items[2].caption, "Ce modèle ?");
  assert.equal(items[3].text, "Je m'en occupe");
});

test("Evolution : texte, vocal en base64, numéro masqué (@lid), groupes", () => {
  const items = evolution.parse({
    event: "messages.upsert",
    instance: "boutique",
    data: { key: { remoteJid: "243812345678@s.whatsapp.net", fromMe: false, id: "X1" }, pushName: "Paul", message: { conversation: "Prix ?" } },
  });
  assert.deepEqual(items, [{ id: "X1", phone: "243812345678", name: "Paul", text: "Prix ?" }]);

  const [voice] = evolution.parse({
    event: "messages.upsert",
    data: { key: { remoteJid: "123@lid", remoteJidAlt: "243899999999@s.whatsapp.net", id: "X2" }, pushName: "Ana", message: { audioMessage: { mimetype: "audio/ogg; codecs=opus" }, base64: "T2dnUw==" } },
  });
  assert.equal(voice.kind, "audio");
  assert.equal(voice.phone, "243899999999");
  assert.equal(voice.mediaBase64, "T2dnUw==");

  assert.deepEqual(evolution.parse({ event: "messages.upsert", data: { key: { remoteJid: "1@g.us", id: "g" }, message: { conversation: "x" } } }), []);
  assert.deepEqual(evolution.parse({ event: "connection.update", data: { state: "open" } }), []);
});

test("Whapi : client au numéro masqué (@lid)", () => {
  const [it] = whapi.parse({ messages: [{ id: "l1", from_me: false, type: "text", chat_id: "98765432109876@lid", text: { body: "Salut" }, from_name: "Zoé" }] });
  assert.equal(it.lid, "98765432109876@lid");
  assert.equal(it.phone, "98765432109876");
  assert.equal(it.text, "Salut");
});
