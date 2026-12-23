"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { createSupabaseBrowser } from "@/lib/supabase/client";
import { ListSkeleton } from "@/components/LoadingSkeleton";
import { ConfirmModal } from "@/components/ConfirmModal";
import { fetchAll } from "@/lib/paginate.mjs";
import { MAX_ITEM_TITLE_LENGTH, normalizeItemTitle } from "@/lib/validate.mjs";

interface Item {
  id: string;
  title: string;
  created_at: string;
}

interface Problem {
  text: string;
  signIn?: boolean;
}

/**
 * Example feature: a personal list. Each person only ever sees their own rows, because the database
 * (not this code) enforces it with privacy rules (RLS) in supabase/migrations/0002_items.sql.
 * Copy this pattern for your own tables, and add each new table to supabase/isolation.json.
 */
export function ItemsClient() {
  // null = not loaded yet. "Failed to load", "empty" and "a list" are three different things to say.
  const [items, setItems] = useState<Item[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [title, setTitle] = useState("");
  const [adding, setAdding] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [toDelete, setToDelete] = useState<Item | null>(null);
  /** Read out by screen readers after a change that only sighted people would notice. */
  const [announcement, setAnnouncement] = useState("");
  const headingRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    let cancelled = false;
    const supabase = createSupabaseBrowser();
    // Every list is read with fetchAll and a stable order: one query stops at 1000 rows without saying so.
    fetchAll<Item>((from, to) =>
      supabase
        .from("items")
        .select("id, title, created_at")
        .order("created_at", { ascending: false })
        .order("id", { ascending: false })
        .range(from, to)
    ).then(({ data, error }) => {
      if (cancelled) return;
      if (error) setLoadFailed(true);
      else setItems(data ?? []);
    });
    return () => {
      cancelled = true;
    };
  }, [attempt]);

  function retry() {
    setLoadFailed(false);
    setAttempt((n) => n + 1);
  }

  /** What to tell the person: a login that has ended needs a new sign-in, not another try. */
  async function explain(text: string): Promise<Problem> {
    const { data } = await createSupabaseBrowser().auth.getSession();
    return data.session ? { text } : { text: "You are signed out. Sign in again to continue.", signIn: true };
  }

  async function addItem(e: React.FormEvent) {
    e.preventDefault();
    setProblem(null);
    const clean = normalizeItemTitle(title);
    if (!clean) {
      setProblem({ text: `Enter a title up to ${MAX_ITEM_TITLE_LENGTH} characters.` });
      return;
    }
    setAdding(true);
    try {
      // user_id fills itself in from the signed-in user (default auth.uid() in the database).
      const { data, error } = await createSupabaseBrowser().from("items").insert({ title: clean }).select("id, title, created_at").single();
      if (error || !data) {
        setProblem(await explain("Could not add the item. Try again."));
        return;
      }
      setItems((list) => [data, ...(list ?? [])]);
      setAnnouncement(`Added ${data.title}`);
      setTitle("");
    } finally {
      setAdding(false);
    }
  }

  async function deleteItem() {
    if (!toDelete) return;
    setProblem(null);
    const { error } = await createSupabaseBrowser().from("items").delete().eq("id", toDelete.id);
    if (error) {
      setProblem(await explain("Could not delete the item. Try again."));
      return;
    }
    setItems((list) => (list ?? []).filter((i) => i.id !== toDelete.id));
    setAnnouncement(`Deleted ${toDelete.title}`);
    // The button that was pressed is gone with its row: put the keyboard back at the top of the list.
    requestAnimationFrame(() => headingRef.current?.focus());
  }

  return (
    <>
      <div className="page-header">
        <h1 className="page-title" ref={headingRef} tabIndex={-1}>Items</h1>
      </div>
      <p className="sr-only" role="status">{announcement}</p>

      <form onSubmit={addItem} className="flex gap-2 mb-5" noValidate>
        <div className="flex-1 min-w-0">
          <label htmlFor="item-title" className="sr-only">
            New item
          </label>
          <input
            id="item-title"
            className="input"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="Add an item"
            maxLength={MAX_ITEM_TITLE_LENGTH}
            autoComplete="off"
          />
        </div>
        <button type="submit" className="btn btn-primary" disabled={adding}>
          {adding ? "Adding…" : "Add"}
        </button>
      </form>
      {problem && (
        <p className="form-error mb-4" role="alert">
          {problem.text}{" "}
          {problem.signIn && <Link href="/sign-in?next=/items" className="link">Sign in</Link>}
        </p>
      )}

      {loadFailed ? (
        <div className="card empty-state" role="alert">
          <p className="mb-4 font-semibold">Could not load your items</p>
          <button type="button" className="btn btn-secondary" onClick={retry}>
            Try again
          </button>
        </div>
      ) : items === null ? (
        <ListSkeleton count={3} />
      ) : items.length === 0 ? (
        <div className="card empty-state">
          <p className="font-semibold">No items yet</p>
        </div>
      ) : (
        <ul className="card list-none p-0">
          {items.map((item) => (
            <li key={item.id} className="list-row">
              <span className="flex-1 min-w-0 break-words">{item.title}</span>
              <button type="button" className="btn btn-ghost" onClick={() => setToDelete(item)} aria-label={`Delete ${item.title}`}>
                Delete
              </button>
            </li>
          ))}
        </ul>
      )}

      <ConfirmModal
        open={toDelete !== null}
        title="Delete this item?"
        message={toDelete ? `"${toDelete.title}" will be gone for good.` : ""}
        confirmLabel="Delete"
        danger
        onConfirm={deleteItem}
        onClose={() => setToDelete(null)}
      />
    </>
  );
}
