import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { ChartSummary, ChartTable, counted, series_summary } from "../src/web/views/chart_text.tsx";

// ── Charts in words ──────────────────────────────────────────────────────────

describe("ChartTable", () => {
  it("draws the readings as a table only a screen reader reads, each row named by its first cell", () => {
    const html = renderToStaticMarkup(<ChartTable caption="Build durations" head={["Build", "Took"]} rows={[["#1 web", "2 min"], ["#2 db", "5 min"]]} />);

    expect(html).toBe(
      '<table class="visually-hidden"><caption>Build durations</caption><thead><tr><th scope="col">Build</th><th scope="col">Took</th></tr></thead>'
      + '<tbody><tr><th scope="row">#1 web</th><td>2 min</td></tr><tr><th scope="row">#2 db</th><td>5 min</td></tr></tbody></table>',
    );
    expect(renderToStaticMarkup(<ChartTable caption="Nothing" head={["A"]} rows={[]} />)).toBe("");
  });
});

describe("series_summary", () => {
  it("says where a line is now, its lowest and its highest", () => {
    const percent = (value: number) => `${value}%`;
    expect(series_summary("Store used", [[1, 40], [2, 70], [3, 62]], percent)).toBe("Store used: 62% now, lowest 40%, highest 70%, over 3 readings.");
    expect(series_summary("Store used", [], percent)).toBe("Store used: no readings yet.");
    expect(renderToStaticMarkup(<ChartSummary text="Store used: no readings yet." />)).toBe('<p class="visually-hidden">Store used: no readings yet.</p>');
  });
});

describe("counted", () => {
  it("counts each state that has any", () => {
    expect(counted([["succeeded", 2], ["failed", 0], ["running", 1]])).toBe("2 succeeded, 1 running");
    expect(counted([["failed", 0]])).toBe("none");
  });
});
