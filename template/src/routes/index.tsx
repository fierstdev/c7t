import { head, server } from "@fierst/c7t";

const notes: string[] = ["Welcome to Construct (c7t)"];

export const getNotes = server(async () => [...notes]);

export const addNote = server(async (text: string) => {
  notes.unshift(text);
  return [...notes];
});

export default function* HomePage() {
  let items = yield* getNotes();
  let draft = "";

  head({ title: "Construct App" });

  return () => (
    <main>
      <h1>Construct (c7t)</h1>
      <form
        class="note-form"
        onSubmit={async (e) => {
          e.preventDefault();
          if (!draft.trim()) return;
          const text = draft.trim();
          draft = "";
          items = await addNote(text);
        }}
      >
        <input bind:value={draft} placeholder="Write a note..." />
        <button type="submit">Save</button>
      </form>
      <ul>
        {items.map((item, i) => (
          <li key={`${i}-${item}`}>{item}</li>
        ))}
      </ul>
    </main>
  );
}
