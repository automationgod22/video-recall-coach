// A cheap, deterministic first check: does a note say anything a question could test?
// "great trick here" does not. Notes that fail go to the Needs detail queue without
// spending a model call. Notes that pass can still be sent back by the model.

const FILLER = new Set(
  `a an the this that these those it its here there
  is are was were be been am do does did done doing have has had will would should can could may might must
  i me my we our you your he she they them his her their
  and or but so if then than as at in on of to for with about from into by up out off over under again later
  very really super just also too more most some any all much many lot lots one how what when where why which who
  great good nice cool awesome amazing best better important useful interesting neat clever brilliant genius perfect wow love like liked
  trick tricks tip tips hack hacks idea ideas thing things stuff part bit point section moment minute video tutorial
  watch see look check remember note noted rewatch revisit use try
  bahut bohot accha acha achha badhiya mast zabardast kamaal sahi sabse
  yeh ye yahan yaha idhar wahan waha wala wali wale
  dekho dekhna dekh yaad rakhna rakho phir dobara baad
  mein me ka ki ke ko se hai hain tha thi ho hoga kya kaise kyun kyu aur par pe bhi hi to toh ek isko isse usko zaroor`
    .split(/\s+/)
    .filter(Boolean),
);

export const GENERIC_DETAIL_SUGGESTION =
  'This note does not say what the technique is. Add three things: what you do (the action), what you do it to ' +
  '(the tool, node or setting, spelled as in the tutorial), and why it helps. Shape: "Do X on Y so that Z."';

/** Returns { enough: true } or { enough: false, suggestion }. */
export function assessNoteDetail(text) {
  const withoutLinks = String(text || '').replace(/(?:https?:\/\/|www\.)\S+/gi, ' ');
  const words = withoutLinks.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}'_.-]*/gu) || [];
  const meaningful = new Set(words.map((w) => w.replace(/[.'-]+$/, '')).filter((w) => w.length > 1 && !FILLER.has(w)));
  if (meaningful.size >= 3) return { enough: true };
  return { enough: false, suggestion: GENERIC_DETAIL_SUGGESTION };
}
