import type { Ref } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type { BoardData } from "../lib/data.ts";
import { name } from "./shared.tsx";

interface Props {
  box: Ref<HTMLDialogElement>;
  data: BoardData;
  bench: string;
  setBench: (id: string) => void;
  picks: string[];
  setPicks: (ids: string[]) => void;
  text: string;
  link: string;
}

export default function Quote({ box, data, bench, setBench, picks, setPicks, text, link }: Props) {
  const [copied, setCopied] = useState(false);
  const words = useRef<HTMLQuoteElement>(null);
  useEffect(() => setCopied(false), [text, link]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(`${text}\n${link}`);
      setCopied(true);
    } catch {
      // Not allowed: select it, so Ctrl+C works.
      getSelection()?.selectAllChildren(words.current!);
    }
  };
  const several = picks.length > 1 ? new Intl.ListFormat("en").format(picks.map((id) => data.providers.find((p) => p.id === id)!.name)) : "";
  return (
    <dialog ref={box} aria-labelledby="quote-title" onClick={(e) => { if (e.target === e.currentTarget) e.currentTarget.close(); }}>
      <div>
        <button type="button" class="close" aria-label="Close" onClick={(e) => e.currentTarget.closest("dialog")!.close()}><svg viewBox="0 0 24 24"><path d="m5 5 14 14M5 19 19 5" /></svg></button>
        <h2 id="quote-title">Quote a result</h2>
        <div class="choose">
          <label>Provider
            <select value={picks.length === 1 ? picks[0] : ""} onChange={(e) => setPicks(e.currentTarget.value ? [e.currentTarget.value] : [])}>
              <option value="">{several || "Best result"}</option>
              {data.providers.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </label>
          <label>Test
            <select value={bench} onChange={(e) => setBench(e.currentTarget.value)}>
              {data.benches.map((b) => <option key={b.id} value={b.id}>{name(b)}</option>)}
            </select>
          </label>
        </div>
        <blockquote ref={words}><p>{text}</p><p>{link}</p></blockquote>
        <div class="share">
          <button type="button" onClick={copy}><span aria-live="polite">{copied ? "Copied" : "Copy"}</span></button>
          <a href={`https://x.com/intent/post?${new URLSearchParams({ text, url: link })}`} target="_blank" rel="noopener">Post on X</a>
        </div>
        <h3>If you're a provider</h3>
        <p>You're welcome to use your results on your site or in a post.</p>
        <ul>
          <li>Say which test it was. Winning one test isn't winning overall.</li>
          <li>Keep the date and the link, because results change with new runs.</li>
          <li>Don't call it a recommendation from us.</li>
        </ul>
      </div>
    </dialog>
  );
}
