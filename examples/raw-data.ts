export interface RawData {
  productName: string;
  totalNumber: string | null;
  status: string;
  valuable: string | null;
}

function raw(cells: [string, string | null, string, string | null][]): RawData[] {
  return cells.map(([productName, totalNumber, status, valuable]) => ({
    productName,
    totalNumber,
    status,
    valuable,
  }));
}

export const rawData = raw([
  ['thingA', '13.0', 'IN_TRANSIT', 'true'],
  ['thingA', '5', 'DELAYED', 'false'],
  ['thingB', null, 'DELAYED', null],
  ['thingC', null, 'IN_TRANSIT', 'false'],
  ['thingD', '1.0', 'DELAYED', 'true'],
  ['thingC', '7.0', 'UNKNOWN', null],
  ['thingC', '20', 'UNKNOWN', null],
  ['thingE', '20', 'DELAYED', 'false'],
]);

export const moreRawData = raw([
  ['thingA', '13.0', 'IN_TRANSIT', 'true'],
  ['thingA', '5', 'DELAYED', 'false'],
  ['thingB', null, 'DELAYED', null],
  ['thingC', null, 'IN_TRANSIT', 'false'],
  ['thingD', '1.0', 'DELAYED', 'true'],
  ['thingC', '7.0', 'UNKNOWN', null],
  ['thingC', '24', 'UNKNOWN', null],
  ['thingE', '20', 'DELAYED', 'false'],
  ['thingA', '13.0', 'IN_TRANSIT', 'true'],
  ['thingA', '5', 'DELAYED', 'false'],
  ['thingB', null, 'DELAYED', null],
  ['thingC', null, 'IN_TRANSIT', 'false'],
  ['thingD', '1.0', 'DELAYED', 'true'],
  ['thingC', '17.0', 'UNKNOWN', null],
  ['thingC', '22', 'UNKNOWN', null],
  ['thingE', '23', 'DELAYED', 'false'],
]);
