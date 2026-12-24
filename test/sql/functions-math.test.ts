import { describe } from 'node:test';
import { fails, gives } from './functions.ts';

describe('rounding', () => {
  gives({
    'if(n = 42, -0.0D, 0.0D)': ['-0.0', '0.0', '0.0'],
    'round(x)': ['3.0', '-1.0', null],
    'round(price, 1)': ['12.4', '-0.1', null],
    'round(n, -1)': ['40', '-10', null],
    'round(2.675D, 2)': '2.68',
    'round(1234567L, -3)': '1235000',
    'bround(x)': ['2.0', '0.0', null],
    'bround(price, 1)': ['12.4', '0.0', null],
    'bround(3.5D)': '4.0',
    'ceil(x)': ['3', '0', null],
    'ceil(price)': ['13', '0', null],
    'floor(x)': ['2', '-1', null],
    'floor(price, 1)': ['12.3', '-0.1', null],
    'floor(x, 1)': ['2.5', '-0.5', null],
    'ceil(-0.1D)': '0',
    "floor(double('NaN'))": '0',
    'rint(x)': ['2.0', '-0.0', null],
    'rint(3.5D)': '4.0',
    'typeof(ceil(price))': 'decimal(9,0)',
    'typeof(round(price, 1))': 'decimal(10,1)',
    'typeof(floor(n))': 'bigint',
  });
  fails([
    'round(x, n)',
    'floor(x, n)',
    'round(x, 1, 2)',
    'round(day)',
  ]);
});

describe('arithmetic', () => {
  gives({
    'abs(n)': ['42', '7', null],
    'abs(price)': ['12.35', '0.05', null],
    'abs(int(-2147483648))': '-2147483648',
    'sign(price)': ['1.0', '-1.0', null],
    'signum(x)': ['1.0', '-1.0', null],
    'negative(n)': ['-42', '7', null],
    'positive(x)': ['2.5', '-0.5', null],
    'mod(n, 5)': ['2', '-2', null],
    'pmod(n, 5)': ['2', '3', null],
    'pmod(x, 0.3D)': ['0.10000000000000009', '0.09999999999999998', null],
    'pmod(n, 0)': null,
    'greatest(n, 3, x)': ['42.0', '3.0', '3.0'],
    'least(n, 3, x)': ['2.5', '-7.0', '3.0'],
    'greatest(NULL, 1)': '1',
    'try_add(2147483647, n)': [null, '2147483640', null],
    'try_divide(n, 0)': null,
    'try_subtract(big, 1)': ['9007199254740992', '-2', null],
    'try_multiply(9223372036854775807, 2)': null,
    'double(-(n * 0))': ['0.0', '0.0', null],
    'double(try_multiply(n, 0))': ['0.0', '0.0', null],
    'n div 4': ['10', '-1', null],
    'factorial(20)': '2432902008176640000',
    'factorial(21)': null,
    'width_bucket(x, 0, 10, 4)': ['2', '0', null],
  });
});

describe('powers, logarithms and angles', () => {
  gives({
    'sqrt(x)': ['1.5811388300841898', 'NaN', null],
    'cbrt(27)': '3.0',
    'pow(2, n)': ['4.398046511104E12', '0.0078125', null],
    'power(x, 2)': ['6.25', '0.25', null],
    'pow(0.71D, 3)': '0.357911',
    'pow(0.29D, 1 / 3)': '0.6619105948026229',
    'pow(1.0000001D, 3e9D)': '1.9423975992963885E130',
    'pow(1.1D, -7700)': '1.8894E-319',
    'pow(x, 1000)': ['Infinity', '9.332636185032189E-302', null],
    'pow(2, 1024)': 'Infinity',
    'pow(-2, -1075)': '-0.0',
    'pow(-8, 1 / 3)': 'NaN',
    'exp(1)': '2.7182818284590455',
    'expm1(0)': '0.0',
    'ln(x)': ['0.9162907318741551', null, null],
    'log(2, 8)': '3.0',
    'log(10)': '2.302585092994046',
    'log10(1000)': '3.0',
    'log2(8)': '3.0',
    'log1p(-1)': null,
    'ln(0)': null,
    'hypot(3, 4)': '5.0',
    'pi()': '3.141592653589793',
    'e()': '2.718281828459045',
    'degrees(pi())': '180.0',
    'radians(180)': '3.141592653589793',
    'sin(0)': '0.0',
    'cos(0)': '1.0',
    'atan2(1, 1)': '0.7853981633974483',
    'cosh(1)': '1.543080634815244',
    'asinh(1)': '0.8813735870195429',
    'atanh(1)': 'Infinity',
    'isnan(sqrt(x))': ['false', 'true', 'false'],
  });
});

describe('digits and bits', () => {
  gives({
    "conv('ff', 16, 10)": '255',
    'conv(n, 10, 2)': [
      '101010',
      '1111111111111111111111111111111111111111111111111111111111111001',
      null,
    ],
    "conv('-10', 16, -10)": '-16',
    "conv('zz', 36, 16)": '50F',
    "conv('12x', 10, 16)": 'C',
    "conv('  12  ', 10, 10)": '12',
    "conv(concat('1', repeat(' ', 90000), '1'), 10, 10)": '1',
    'hex(n)': ['2A', 'FFFFFFFFFFFFFFF9', null],
    'hex(word)': ['48656C6C6F', '53747261C39F65F09F9880', null],
    'bin(n)': [
      '101010',
      '1111111111111111111111111111111111111111111111111111111111111001',
      null,
    ],
    "string(unhex('4A4B'))": 'JK',
    "unhex('zz')": null,
    'n & 15': ['10', '9', null],
    'n | 1': ['43', '-7', null],
    'n ^ 3': ['41', '-6', null],
    '~n': ['-43', '6', null],
    'shiftleft(n, 2)': ['168', '-28', null],
    'shiftright(n, 1)': ['21', '-4', null],
    'shiftrightunsigned(n, 28)': ['0', '15', null],
    'bit_count(n)': ['3', '62', null],
    'getbit(n, 1)': ['1', '0', null],
    'shiftleft(1, 33)': '2',
    'shiftleft(1L, 33)': '8589934592',
  });
  fails([
    'getbit(1, 32)',
    'bin(list)',
  ]);
});
