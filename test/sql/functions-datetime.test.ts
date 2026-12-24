import { describe } from 'node:test';
import { fails, gives } from './functions.ts';

describe('parts', () => {
  gives({
    'year(day)': ['2024', '1969', null],
    'month(moment)': ['2', '12', null],
    'quarter(day)': ['1', '4', null],
    'dayofmonth(day)': ['29', '31', null],
    'dayofweek(day)': ['5', '4', null],
    'weekday(day)': ['3', '2', null],
    'dayofyear(day)': ['60', '365', null],
    'weekofyear(day)': ['9', '1', null],
    'hour(moment)': ['13', '23', null],
    'minute(moment)': ['45', '59', null],
    'second(moment)': ['6', '59', null],
    'EXTRACT(YEAROFWEEK FROM day)': ['2024', '1970', null],
    'EXTRACT(SECOND FROM moment)': ['6.789000', '59.500000', null],
    "date_part('week', day)": ['9', '1', null],
    "date_part('dow_iso', day)": ['4', '3', null],
    'last_day(day)': ['2024-02-29', '1969-12-31', null],
    "next_day(day, 'Mon')": ['2024-03-04', '1970-01-05', null],
    "next_day(day, 'x')": null,
    'unix_date(day)': ['19782', '-1', null],
    'date_from_unix_date(19000)': '2022-01-08',
    "weekofyear('2021-01-03')": '53',
  });
  fails([
    "date_part('eon', day)",
    'year(list)',
  ]);
});

describe('arithmetic', () => {
  gives({
    'date_add(day, 1)': ['2024-03-01', '1970-01-01', null],
    'date_sub(day, n)': ['2024-01-18', '1970-01-07', null],
    'dateadd(day, 1)': ['2024-03-01', '1970-01-01', null],
    "datediff(day, '2024-01-01')": ['59', '-19724', null],
    'add_months(day, 12)': ['2025-02-28', '1970-12-31', null],
    "add_months('2024-01-31', 1)": '2024-02-29',
    'months_between(moment, day)': ['0.0', '0.0', null],
    "months_between('2024-03-31', '2024-02-29')": '1.0',
    "months_between('2024-03-15', '2024-02-29', false)": '0.5483870967741935',
    'day + INTERVAL 1 MONTH': ['2024-03-29', '1970-01-31', null],
    "moment - INTERVAL '1 02:00' DAY TO MINUTE": [
      '2024-02-28 11:45:06.789',
      '1969-12-30 21:59:59.5',
      null,
    ],
    'timestampadd(MONTH, 1, moment)': ['2024-03-29 13:45:06.789', '1970-01-31 23:59:59.5', null],
    'timestampadd(HOUR, -1, moment)': ['2024-02-29 12:45:06.789', '1969-12-31 22:59:59.5', null],
    "timestampdiff(DAY, day, '2024-03-31')": ['31', '19814', null],
    'date_diff(MONTH, day, moment)': ['0', '0', null],
    'make_date(n + 2000, 2, 28)': ['2042-02-28', '1993-02-28', null],
    'make_date(2023, 2, 29)': null,
    'make_timestamp(2024, 2, 29, 1, 2, 3.5)': '2024-02-29 01:02:03.5',
    'make_dt_interval(1, 2, 3, 4.5)': "INTERVAL '1 02:03:04.5' DAY TO SECOND",
    'make_ym_interval(1, 2)': "INTERVAL '1-2' YEAR TO MONTH",
    'make_interval(1, 2, 0, 3)': '1 years 2 months 3 days',
  });
  fails([
    "date_add(day, 'x')",
    'date_add(day, 1.5)',
    'timestampadd(EON, 1, moment)',
  ]);
});

describe('truncation', () => {
  gives({
    "trunc(day, 'month')": ['2024-02-01', '1969-12-01', null],
    "trunc(day, 'Q')": null,
    "trunc(day, 'week')": ['2024-02-26', '1969-12-29', null],
    "trunc(day, 'hour')": null,
    "date_trunc('hour', moment)": ['2024-02-29 13:00:00', '1969-12-31 23:00:00', null],
    "date_trunc('week', moment)": ['2024-02-26 00:00:00', '1969-12-29 00:00:00', null],
    "date_trunc('MILLISECOND', moment)": [
      '2024-02-29 13:45:06.789',
      '1969-12-31 23:59:59.5',
      null,
    ],
    "date_trunc('x', moment)": null,
  });
});

describe('texts', () => {
  gives({
    "date_format(moment, 'yyyy-MM-dd HH:mm:ss.SSS')": [
      '2024-02-29 13:45:06.789',
      '1969-12-31 23:59:59.500',
      null,
    ],
    "date_format(moment, 'EEEE, d MMMM y')": [
      'Thursday, 29 February 2024',
      'Wednesday, 31 December 1969',
      null,
    ],
    "date_format(moment, 'E dd/MMM/yy h:mm a')": [
      'Thu 29/Feb/24 1:45 PM',
      'Wed 31/Dec/69 11:59 PM',
      null,
    ],
    "date_format(moment, 'D Q QQQ F')": ['60 1 Q1 5', '365 4 Q4 5', null],
    [`date_format(day, "yyyy 'year' XXX")`]: ['2024 year Z', '1969 year Z', null],
    "to_date('29/02/2024', 'dd/MM/yyyy')": '2024-02-29',
    "to_date('2024-02-30')": null,
    "to_date('2024-2-3')": '2024-02-03',
    "to_timestamp('2024-02-29 1:02:03.5')": '2024-02-29 01:02:03.5',
    "to_timestamp('2024-02-29T01:02:03+02:00')": '2024-02-28 23:02:03',
    "to_timestamp('Feb 29, 2024 5 PM', 'MMM d, yyyy h a')": '2024-02-29 17:00:00',
    "try_to_timestamp('x')": null,
    'unix_timestamp(moment)': ['1709214306', '0', null],
    "unix_timestamp('2024-02-29', 'yyyy-MM-dd')": '1709164800',
    'to_unix_timestamp(day)': ['1709164800', '-86400', null],
    'from_unixtime(n)': ['1970-01-01 00:00:42', '1969-12-31 23:59:53', null],
    "from_unixtime(0, 'dd.MM.yyyy')": '01.01.1970',
    'timestamp_seconds(x)': ['1970-01-01 00:00:02.5', '1969-12-31 23:59:59.5', null],
    'timestamp_millis(n)': ['1970-01-01 00:00:00.042', '1969-12-31 23:59:59.993', null],
    'unix_micros(moment)': ['1709214306789000', '-500000', null],
    'unix_millis(moment)': ['1709214306789', '-500', null],
    'unix_seconds(moment)': ['1709214306', '-1', null],
    'typeof(to_timestamp_ntz(word))': 'timestamp_ntz',
  });
  fails([
    "date_format(moment, 'bb')",
    "date_format(moment, 'YYYY')",
  ]);
});

describe('time zones', () => {
  gives(
    {
      'string(moment)': ['2024-02-29 08:45:06.789', '1969-12-31 18:59:59.5', null],
      'hour(moment)': ['8', '18', null],
      'string(CAST(day AS TIMESTAMP))': ['2024-02-29 00:00:00', '1969-12-31 00:00:00', null],
      'unix_timestamp(day)': ['1709182800', '-68400', null],
      "date_format(moment, 'yyyy-MM-dd HH:mm z XXX VV')": [
        '2024-02-29 08:45 EST -05:00 America/New_York',
        '1969-12-31 18:59 EST -05:00 America/New_York',
        null,
      ],
      "from_utc_timestamp(moment, 'Asia/Tokyo')": [
        '2024-02-29 17:45:06.789',
        '1970-01-01 03:59:59.5',
        null,
      ],
      "to_utc_timestamp(moment, '+02:00')": [
        '2024-02-29 06:45:06.789',
        '1969-12-31 16:59:59.5',
        null,
      ],
      "convert_timezone('Europe/Paris', 'UTC', TIMESTAMP_NTZ '2024-07-01 12:00:00')":
        '2024-07-01 10:00:00',
      "CAST('2024-03-10 02:30:00' AS TIMESTAMP)": '2024-03-10 03:30:00',
      "CAST('2024-03-09 12:00:00' AS TIMESTAMP) + INTERVAL 1 DAY": '2024-03-10 12:00:00',
      "CAST('2024-03-09 12:00:00' AS TIMESTAMP) + INTERVAL 24 HOURS": '2024-03-10 12:00:00',
      "unix_timestamp(CAST('2024-11-03 01:30:00' AS TIMESTAMP))": '1730611800',
      "date_trunc('day', CAST('2024-11-03 12:00:00' AS TIMESTAMP) )": '2024-11-03 00:00:00',
      "timestampdiff(HOUR, DATE '2024-03-10', DATE '2024-03-11')": '24',
      'to_date(moment)': ['2024-02-29', '1969-12-31', null],
      'current_timezone()': 'America/New_York',
    },
    'America/New_York',
  );
  gives(
    {
      "unix_timestamp(TIMESTAMP '1911-01-01 00:00:00')": '-1861878600',
      "date_trunc('year', TIMESTAMP '1911-06-14 09:14:54')": '1911-01-01 00:00:00',
      "TIMESTAMP '2011-12-30 12:00:00'": '2011-12-31 12:00:00',
    },
    'Pacific/Apia',
  );
});
