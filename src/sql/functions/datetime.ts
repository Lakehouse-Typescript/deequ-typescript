import { DATE, SHORT, BYTE, INTEGER } from '../../types/data-type.ts';
import { FunctionLibrary } from './library.ts';

const library = new FunctionLibrary();
export { library as datetimeFunctions };

/** Spark takes a day count of these types as it is and any other type only as a constant text. */
const DAY_COUNT = { exactly: [INTEGER, SHORT, BYTE] } as const;

library.scalar('date_add', [DATE, DAY_COUNT], DATE, (days, count) => (days + count) | 0);
library.scalar('date_sub', [DATE, DAY_COUNT], DATE, (days, count) => (days - count) | 0);
