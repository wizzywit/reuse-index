import { Avatar } from '@sample/ui/src/Avatar';

export class ReportStore {
  private rows: string[] = [];
  add(row: string): void {
    this.rows.push(row);
  }
}

export type ReportRow = { id: string; total: number };

export function ReportPage({ owner }: { owner: string }) {
  return (
    <section>
      <Avatar label={owner} />
    </section>
  );
}
