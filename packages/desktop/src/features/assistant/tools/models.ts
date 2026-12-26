/**
 * Duplicating the active model. The copy is a new model in the Models
 * panel; the active model stays the one the turn works on (a turn never
 * switches models, turn.ts), so the copy keeps the model as it was when it
 * was made. The list of models is not part of Undo: the change says so.
 */
import { checkedName, defineTool, quoted } from "./model-view";

interface Input {
  name?: string;
}

export const duplicateModelTool = defineTool<Input>({
  name: "duplicate_model",
  description:
    "Copies the active model, as it is now, as a new model in the Models panel (named `name`, or \"<name> (copy)\"). " +
    "The active model stays the one you edit: use it to keep the current state before changes the user wants to " +
    "compare. Returns the copy's name. Undo does not remove the copy.",
  inputSchema: {
    type: "object",
    properties: { name: { type: "string", minLength: 1, description: "The copy's name." } },
    additionalProperties: false,
  },
  mutates: false,
  run: (given, store) => {
    const named = checkedName(given.name);
    if ("rejection" in named) return named.rejection;
    const input: Input = { ...given, ...named };
    const s = store.getState();
    const source = s.models.find((m) => m.id === s.activeModelId);
    const id = s.duplicateModel(s.activeModelId, { activate: false });
    if (!id || !source) return { ok: false, error: "The model could not be copied." };
    if (input.name !== undefined) store.getState().renameModel(id, input.name);
    const name = store.getState().models.find((m) => m.id === id)!.name;
    return {
      ok: true,
      data: { name },
      changes: [`Copied model ${quoted(source.name)} as ${quoted(name)} (a new model in the Models panel; Undo does not remove it).`],
    };
  },
});
