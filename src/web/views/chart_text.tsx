// What a chart shows, in words for a screen reader: X-App's charts draw an image named only by their title, so each
// chart X-Nix draws gets its readings as a table, or a line's range as a sentence, that only assistive technology reads.

import type { ReactNode } from "react";

// A chart's readings as a table no one sees, the first cell of each row naming it.
export function ChartTable({ caption, head, rows }: { caption: string; head: string[]; rows: ReactNode[][] }) {
  if (rows.length === 0) return null;
  return (
    <table className="visually-hidden">
      <caption>{caption}</caption>
      <thead><tr>{head.map((label) => <th key={label} scope="col">{label}</th>)}</tr></thead>
      <tbody>
        {rows.map((row, index) => (
          <tr key={index}>{row.map((cell, column) => (column === 0 ? <th key={column} scope="row">{cell}</th> : <td key={column}>{cell}</td>))}</tr>
        ))}
      </tbody>
    </table>
  );
}

// One line's readings as a sentence: where it is now, and its lowest and highest.
export function series_summary(title: string, points: [epoch: number, value: number][], format: (value: number) => string): string {
  const last = points.at(-1);
  if (last === undefined) return `${title}: no readings yet.`;
  const values = points.map(([, value]) => value);
  return `${title}: ${format(last[1])} now, lowest ${format(Math.min(...values))}, highest ${format(Math.max(...values))}, over ${points.length} readings.`;
}

// A sentence no one sees, beside the chart it describes.
export function ChartSummary({ text }: { text: string }) {
  return <p className="visually-hidden">{text}</p>;
}

// How many of each state, such as "2 succeeded, 1 failed", leaving out those with none.
export function counted(counts: [label: string, count: number][]): string {
  const some = counts.filter(([, count]) => count > 0);
  return some.length === 0 ? "none" : some.map(([label, count]) => `${count} ${label}`).join(", ");
}
