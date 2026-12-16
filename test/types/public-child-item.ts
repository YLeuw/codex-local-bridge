import { visibleChildItem } from '../../src/child-output.mjs';

const row = visibleChildItem({ id: 'sample', type: 'agentMessage', text: 'hello' });
if (row) {
  // @ts-expect-error Raw transcript paths never cross the public boundary.
  row.path;
  // @ts-expect-error Reasoning is outside the public union.
  if (row.type === 'reasoning') throw Error();
  if (row.type === 'agentMessage') {
    const text: string | undefined = row.text;
    // @ts-expect-error Only command items can contain command output.
    row.aggregatedOutput;
    void text;
  }
  if (row.type === 'commandExecution') {
    // @ts-expect-error An exit status cannot be assumed to be text.
    const code: string = row.exitCode;
    void code;
  }
}
