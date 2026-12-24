import { describe } from 'node:test';
import { gives } from './functions.ts';

describe('casts of texts', () => {
  gives({
    "cast(' 12.5 ' AS decimal(5,1))": '12.5',
    "cast('１２.５' AS decimal(5,1))": '12.5',
    "cast('٣४' AS decimal(5,1))": '34.0',
    "cast('１２' AS int)": null,
    "cast(concat(repeat(' ', 50000), '1', repeat(' ', 50000), 'x') AS double)": null,
    "cast(concat(repeat(' ', 50000), '1.5d', repeat(' ', 50000)) AS double)": '1.5',
    "cast('2024-01-05 10:00:00 Mars/Base' AS timestamp)": null,
    "cast('2024-01-05 10:00:00 Europe/Paris' AS timestamp)": '2024-01-05 09:00:00',
  });
});
