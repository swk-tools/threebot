import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyActivation, classifyKey, kindOfName, type Target } from "../src/consequential.mts";
const base: Target = { names: ["Next"], control: true, link: false, editable: false, multiline: false, search: false, submits: false, form: null };
const field: Target = { ...base, names: ["Name"], control: false, editable: true };
test("names match whole words, in any of the languages", () => {
  for (const [name, kind] of [["Pay now", "pay"], ["Eliminar cuenta", "delete"], ["Löschen", "delete"], ["Envoyer", "send"], ["注文を確定", "pay"], ["삭제", "delete"], ["Bekreft", "send"], ["Publish changes", "publish"]] as const) assert.equal(kindOfName([name]), kind, name);
  for (const name of ["Shipping", "Payload docs", "Senders", "Shareholders", "Undeleted scenes", "Detalles del pedido", "Next", "Delta", "Repost guidelines"]) assert.equal(kindOfName([name]), null, name);
});
test("clicks", () => {
  assert.equal(classifyActivation({ ...base, link: true, names: ["Release notes"] }), null);
  assert.equal(classifyActivation({ ...base, link: true, names: ["Delete"] }), "delete");
  assert.equal(classifyActivation({ ...base, link: true, names: ["Delete account"] }), "delete");
  assert.equal(classifyActivation(base), null);
  assert.equal(classifyActivation({ ...base, names: ["", " "] }), "unnamed");
  assert.equal(classifyActivation({ ...base, names: ["wrapper", "Delete"] }), "delete");
  assert.equal(classifyActivation({ ...base, submits: true, form: { method: "post", payment: false, submitNames: [] } }), "submit");
  assert.equal(classifyActivation({ ...base, submits: true, form: { method: "get", payment: false, submitNames: [] } }), null);
  assert.equal(classifyActivation({ ...base, submits: true, form: { method: "get", payment: true, submitNames: [] } }), "pay");
  assert.equal(classifyActivation({ ...field, names: ["Send to"] }), null);
  // Putting the caret in a field of a card form pays nothing; Enter there does.
  const card: Target = { ...field, submits: true, form: { method: "post", payment: true, submitNames: [] } };
  assert.equal(classifyActivation(card), null);
  assert.equal(classifyKey("Enter", [], card), "pay");
});
test("keys", () => {
  assert.equal(classifyKey("Enter", [], null), "keyboard");
  assert.equal(classifyKey("Enter", [], { ...field, search: true }), null);
  assert.equal(classifyKey("Enter", [], { ...field, multiline: true }), "send");
  assert.equal(classifyKey("Enter", ["Shift"], { ...field, multiline: true }), null);
  assert.equal(classifyKey("Enter", ["Control"], field), "send");
  assert.equal(classifyKey("Enter", [], field), "submit");
  assert.equal(classifyKey("Enter", [], { ...field, form: { method: "get", payment: false, submitNames: ["Buscar"] } }), null);
  assert.equal(classifyKey("Enter", [], { ...field, form: { method: "get", payment: false, submitNames: ["Delete"] } }), "delete");
  assert.equal(classifyKey("Space", [], { ...base, names: ["Pay"] }), "pay");
  assert.equal(classifyKey("a", ["Control"], field), null);
  assert.equal(classifyKey("#", [], null), "keyboard");
  assert.equal(classifyKey("Delete", [], null), "delete");
  assert.equal(classifyKey("Tab", [], null), null);
});
