const test = require('node:test');
const assert = require('node:assert/strict');
const service = require('../dist/services/customFieldsService');
const { customFieldError } = require('./fixtures/fake-paperless');

const OPTIONS = [{ id: 'a1', label: 'Private' }, { id: 'b2', label: 'Business' }];
const convert = (type, value) => service.toPaperlessValue({ id: 1, name: 'Field', type, options: OPTIONS }, value);

test('model values are converted to what Paperless stores', () => {
  const cases = [
    ['string', ' Invoice ', 'Invoice'],
    ['string', 42, '42'],
    ['longtext', 'x'.repeat(500), 'x'.repeat(500)],
    ['integer', '12', 12],
    ['float', '12,5', 12.5],
    ['monetary', '12,34', '12.34'],
    ['monetary', "CHF 1'234.50", 'CHF1234.50'],
    ['monetary', 'Fr. 99.–'.replace('.–', '.00'), 'CHF99.00'],
    ['monetary', '1.234,56 €', 'EUR1234.56'],
    ['monetary', '$1,250', 'USD1250.00'],
    ['monetary', 7.5, '7.50'],
    ['boolean', 'Ja', true],
    ['boolean', false, false],
    ['date', '12. März 2024', '2024-03-12'],
    ['date', 'March 12, 2024', '2024-03-12'],
    ['date', '2024-03-12T23:30:00Z', '2024-03-12'],
    ['url', 'https://example.com/invoice.pdf', 'https://example.com/invoice.pdf'],
    ['select', 'business', 'b2'],
    ['documentlink', '12', [12]],
    ['documentlink', '12, 13', [12, 13]]
  ];
  for (const [type, input, expected] of cases) {
    const result = convert(type, input);
    assert.deepEqual(result, { value: expected }, `${type}: ${JSON.stringify(input)}`);
    assert.equal(customFieldError({ data_type: type, extra_data: { select_options: OPTIONS } }, result.value), null);
  }
});

test('values that do not fit are refused, and the reason does not repeat them', () => {
  const cases = [
    ['string', 'x'.repeat(129)], ['integer', '12.5'], ['integer', '99999999999'], ['float', 'many'], ['monetary', 'twelve'],
    ['boolean', 'maybe'], ['date', 'tomorrow'], ['date', '31.02.2024'], ['url', 'not a url'], ['select', 'Other'],
    ['documentlink', 'invoice 12'], ['string', { nested: true }]
  ];
  for (const [type, input] of cases) {
    const result = convert(type, input);
    assert.ok(result.reason, `${type}: ${JSON.stringify(input)}`);
    if (typeof input === 'string') assert.ok(!result.reason.includes(input));
  }
});

test('select options are read as Paperless sends them', () => {
  const field = service.normalizeField({ id: 3, name: 'Kind', data_type: 'select', extra_data: { select_options: OPTIONS } });
  assert.deepEqual(field.allowed_values, ['Private', 'Business']);
  assert.doesNotMatch(service.formatForPrompt([field]), /object Object/);
});
