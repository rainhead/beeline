import { describe, expect, it } from "vitest";
import { DataTable } from "../src/app/views/components/index.js";

const html = (node: unknown): string => String(node);

describe("DataTable drawing its own cells", () => {
  const rows = [
    { sample: "OBAS-00657", date: "Jul 14", count: 12, note: "kept" },
    { sample: "OBAS-00658", date: "Jul 15", count: 3, note: "kept" },
  ];

  it("puts the alignment class on the heading and on every cell of the column, and none on text", () => {
    const out = html(
      <DataTable
        rows={rows}
        columns={[
          { label: "Sample", align: "code", cell: (r) => r.sample },
          { label: "Date", align: "date", cell: (r) => r.date },
          { label: "Specimens", align: "number", cell: (r) => r.count },
          { label: "Note", cell: (r) => r.note },
        ]}
      />,
    );
    expect(out).toContain('<th class="align-code">Sample</th>');
    expect(out).toContain('<th class="align-date">Date</th>');
    expect(out).toContain('<th class="align-number">Specimens</th>');
    expect(out).toContain("<th>Note</th>");
    expect(out.match(/<td class="align-code">/g)).toHaveLength(2);
    expect(out.match(/<td class="align-date">/g)).toHaveLength(2);
    expect(out.match(/<td class="align-number">/g)).toHaveLength(2);
    expect(out.match(/<td>kept<\/td>/g)).toHaveLength(2);
    expect(out).toContain('<td class="align-number">12</td>');
  });

  it("calls each column's cell once per row, in row order", () => {
    const seen: string[] = [];
    html(
      <DataTable
        rows={rows}
        columns={[
          {
            label: "Sample",
            cell: (r) => {
              seen.push(r.sample);
              return r.sample;
            },
          },
        ]}
      />,
    );
    expect(seen).toEqual(["OBAS-00657", "OBAS-00658"]);
  });

  it("adds a cell class beside the alignment's, and keeps a hidden heading's name", () => {
    const out = html(
      <DataTable
        rows={rows}
        columns={[
          { label: "Specimens", align: "number", cellClass: "actions", cell: (r) => r.count },
          { label: "Links", hidden: true, cell: () => "x" },
        ]}
      />,
    );
    expect(out).toContain('<td class="align-number actions">12</td>');
    expect(out).toContain('<th aria-label="Links"></th>');
  });

  it("still takes rows as children, with an aligned heading", () => {
    const out = html(
      <DataTable columns={["Line", { label: "OBA", align: "number" }]}>
        <tr>
          <td>one</td>
          <td class="align-number">4</td>
        </tr>
      </DataTable>,
    );
    expect(out).toContain("<th>Line</th>");
    expect(out).toContain('<th class="align-number">OBA</th>');
    expect(out).toContain("<td>one</td>");
  });
});

describe("alignment styles", () => {
  it("sets numbers right-aligned in tabular digits, including a heading that holds a menu", async () => {
    const { readFile } = await import("node:fs/promises");
    const css = await readFile("src/app/static/components.css", "utf8");
    expect(css).toMatch(/\.align-number \{ text-align: right; font-variant-numeric: tabular-nums; \}/);
    expect(css).toMatch(/th\.align-number details\.col-menu > summary \{ justify-content: flex-end; \}/);
    expect(css).toMatch(/\.align-date \{ white-space: nowrap; \}/);
    expect(css).toMatch(/td\.align-code \{[^}]*font-family: var\(--md-sys-typescale-mono\)/);
  });
});
