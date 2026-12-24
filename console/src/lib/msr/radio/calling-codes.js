/**
 * ITU-T E.164 country calling codes.
 *
 * Each row is `[code, ISO 3166-1 alpha-2, country/territory]`. Several
 * territories share a code (`1` is the NANP, `7` is Russia and Kazakhstan);
 * `splitCallingCode()` resolves the longest assigned prefix and leaves the
 * national significant number untouched.
 */

/** @typedef {readonly [string, string, string]} CallingCodeEntry */

/** @type {ReadonlyArray<CallingCodeEntry>} */
export const CALLING_CODE_TABLE = Object.freeze([
  ['1', 'US', 'United States / Canada (NANP)'],
  ['7', 'RU', 'Russia / Kazakhstan'],
  ['20', 'EG', 'Egypt'],
  ['27', 'ZA', 'South Africa'],
  ['30', 'GR', 'Greece'],
  ['31', 'NL', 'Netherlands'],
  ['32', 'BE', 'Belgium'],
  ['33', 'FR', 'France'],
  ['34', 'ES', 'Spain'],
  ['36', 'HU', 'Hungary'],
  ['39', 'IT', 'Italy'],
  ['40', 'RO', 'Romania'],
  ['41', 'CH', 'Switzerland'],
  ['43', 'AT', 'Austria'],
  ['44', 'GB', 'United Kingdom'],
  ['45', 'DK', 'Denmark'],
  ['46', 'SE', 'Sweden'],
  ['47', 'NO', 'Norway'],
  ['48', 'PL', 'Poland'],
  ['49', 'DE', 'Germany'],
  ['51', 'PE', 'Peru'],
  ['52', 'MX', 'Mexico'],
  ['53', 'CU', 'Cuba'],
  ['54', 'AR', 'Argentina'],
  ['55', 'BR', 'Brazil'],
  ['56', 'CL', 'Chile'],
  ['57', 'CO', 'Colombia'],
  ['58', 'VE', 'Venezuela'],
  ['60', 'MY', 'Malaysia'],
  ['61', 'AU', 'Australia'],
  ['62', 'ID', 'Indonesia'],
  ['63', 'PH', 'Philippines'],
  ['64', 'NZ', 'New Zealand'],
  ['65', 'SG', 'Singapore'],
  ['66', 'TH', 'Thailand'],
  ['81', 'JP', 'Japan'],
  ['82', 'KR', 'South Korea'],
  ['84', 'VN', 'Vietnam'],
  ['86', 'CN', 'China'],
  ['90', 'TR', 'Turkey'],
  ['91', 'IN', 'India'],
  ['92', 'PK', 'Pakistan'],
  ['93', 'AF', 'Afghanistan'],
  ['94', 'LK', 'Sri Lanka'],
  ['95', 'MM', 'Myanmar'],
  ['98', 'IR', 'Iran'],
  ['211', 'SS', 'South Sudan'],
  ['212', 'MA', 'Morocco'],
  ['213', 'DZ', 'Algeria'],
  ['216', 'TN', 'Tunisia'],
  ['218', 'LY', 'Libya'],
  ['220', 'GM', 'Gambia'],
  ['221', 'SN', 'Senegal'],
  ['222', 'MR', 'Mauritania'],
  ['223', 'ML', 'Mali'],
  ['224', 'GN', 'Guinea'],
  ['225', 'CI', 'Ivory Coast'],
  ['226', 'BF', 'Burkina Faso'],
  ['227', 'NE', 'Niger'],
  ['228', 'TG', 'Togo'],
  ['229', 'BJ', 'Benin'],
  ['230', 'MU', 'Mauritius'],
  ['231', 'LR', 'Liberia'],
  ['232', 'SL', 'Sierra Leone'],
  ['233', 'GH', 'Ghana'],
  ['234', 'NG', 'Nigeria'],
  ['235', 'TD', 'Chad'],
  ['236', 'CF', 'Central African Republic'],
  ['237', 'CM', 'Cameroon'],
  ['238', 'CV', 'Cape Verde'],
  ['239', 'ST', 'São Tomé and Príncipe'],
  ['240', 'GQ', 'Equatorial Guinea'],
  ['241', 'GA', 'Gabon'],
  ['242', 'CG', 'Republic of the Congo'],
  ['243', 'CD', 'Democratic Republic of the Congo'],
  ['244', 'AO', 'Angola'],
  ['245', 'GW', 'Guinea-Bissau'],
  ['246', 'IO', 'British Indian Ocean Territory'],
  ['247', 'AC', 'Ascension Island'],
  ['248', 'SC', 'Seychelles'],
  ['249', 'SD', 'Sudan'],
  ['250', 'RW', 'Rwanda'],
  ['251', 'ET', 'Ethiopia'],
  ['252', 'SO', 'Somalia'],
  ['253', 'DJ', 'Djibouti'],
  ['254', 'KE', 'Kenya'],
  ['255', 'TZ', 'Tanzania'],
  ['256', 'UG', 'Uganda'],
  ['257', 'BI', 'Burundi'],
  ['258', 'MZ', 'Mozambique'],
  ['260', 'ZM', 'Zambia'],
  ['261', 'MG', 'Madagascar'],
  ['262', 'RE', 'Réunion'],
  ['263', 'ZW', 'Zimbabwe'],
  ['264', 'NA', 'Namibia'],
  ['265', 'MW', 'Malawi'],
  ['266', 'LS', 'Lesotho'],
  ['267', 'BW', 'Botswana'],
  ['268', 'SZ', 'Eswatini'],
  ['269', 'KM', 'Comoros'],
  ['290', 'SH', 'Saint Helena'],
  ['291', 'ER', 'Eritrea'],
  ['297', 'AW', 'Aruba'],
  ['298', 'FO', 'Faroe Islands'],
  ['299', 'GL', 'Greenland'],
  ['350', 'GI', 'Gibraltar'],
  ['351', 'PT', 'Portugal'],
  ['352', 'LU', 'Luxembourg'],
  ['353', 'IE', 'Ireland'],
  ['354', 'IS', 'Iceland'],
  ['355', 'AL', 'Albania'],
  ['356', 'MT', 'Malta'],
  ['357', 'CY', 'Cyprus'],
  ['358', 'FI', 'Finland'],
  ['359', 'BG', 'Bulgaria'],
  ['370', 'LT', 'Lithuania'],
  ['371', 'LV', 'Latvia'],
  ['372', 'EE', 'Estonia'],
  ['373', 'MD', 'Moldova'],
  ['374', 'AM', 'Armenia'],
  ['375', 'BY', 'Belarus'],
  ['376', 'AD', 'Andorra'],
  ['377', 'MC', 'Monaco'],
  ['378', 'SM', 'San Marino'],
  ['379', 'VA', 'Vatican City'],
  ['380', 'UA', 'Ukraine'],
  ['381', 'RS', 'Serbia'],
  ['382', 'ME', 'Montenegro'],
  ['383', 'XK', 'Kosovo'],
  ['385', 'HR', 'Croatia'],
  ['386', 'SI', 'Slovenia'],
  ['387', 'BA', 'Bosnia and Herzegovina'],
  ['389', 'MK', 'North Macedonia'],
  ['420', 'CZ', 'Czechia'],
  ['421', 'SK', 'Slovakia'],
  ['423', 'LI', 'Liechtenstein'],
  ['500', 'FK', 'Falkland Islands'],
  ['501', 'BZ', 'Belize'],
  ['502', 'GT', 'Guatemala'],
  ['503', 'SV', 'El Salvador'],
  ['504', 'HN', 'Honduras'],
  ['505', 'NI', 'Nicaragua'],
  ['506', 'CR', 'Costa Rica'],
  ['507', 'PA', 'Panama'],
  ['508', 'PM', 'Saint Pierre and Miquelon'],
  ['509', 'HT', 'Haiti'],
  ['590', 'GP', 'Guadeloupe'],
  ['591', 'BO', 'Bolivia'],
  ['592', 'GY', 'Guyana'],
  ['593', 'EC', 'Ecuador'],
  ['594', 'GF', 'French Guiana'],
  ['595', 'PY', 'Paraguay'],
  ['596', 'MQ', 'Martinique'],
  ['597', 'SR', 'Suriname'],
  ['598', 'UY', 'Uruguay'],
  ['599', 'CW', 'Curaçao / Caribbean Netherlands'],
  ['670', 'TL', 'East Timor'],
  ['672', 'NF', 'Norfolk Island'],
  ['673', 'BN', 'Brunei'],
  ['674', 'NR', 'Nauru'],
  ['675', 'PG', 'Papua New Guinea'],
  ['676', 'TO', 'Tonga'],
  ['677', 'SB', 'Solomon Islands'],
  ['678', 'VU', 'Vanuatu'],
  ['679', 'FJ', 'Fiji'],
  ['680', 'PW', 'Palau'],
  ['681', 'WF', 'Wallis and Futuna'],
  ['682', 'CK', 'Cook Islands'],
  ['683', 'NU', 'Niue'],
  ['685', 'WS', 'Samoa'],
  ['686', 'KI', 'Kiribati'],
  ['687', 'NC', 'New Caledonia'],
  ['688', 'TV', 'Tuvalu'],
  ['689', 'PF', 'French Polynesia'],
  ['690', 'TK', 'Tokelau'],
  ['691', 'FM', 'Micronesia'],
  ['692', 'MH', 'Marshall Islands'],
  ['850', 'KP', 'North Korea'],
  ['852', 'HK', 'Hong Kong'],
  ['853', 'MO', 'Macau'],
  ['855', 'KH', 'Cambodia'],
  ['856', 'LA', 'Laos'],
  ['880', 'BD', 'Bangladesh'],
  ['886', 'TW', 'Taiwan'],
  ['960', 'MV', 'Maldives'],
  ['961', 'LB', 'Lebanon'],
  ['962', 'JO', 'Jordan'],
  ['963', 'SY', 'Syria'],
  ['964', 'IQ', 'Iraq'],
  ['965', 'KW', 'Kuwait'],
  ['966', 'SA', 'Saudi Arabia'],
  ['967', 'YE', 'Yemen'],
  ['968', 'OM', 'Oman'],
  ['970', 'PS', 'Palestine'],
  ['971', 'AE', 'United Arab Emirates'],
  ['972', 'IL', 'Israel'],
  ['973', 'BH', 'Bahrain'],
  ['974', 'QA', 'Qatar'],
  ['975', 'BT', 'Bhutan'],
  ['976', 'MN', 'Mongolia'],
  ['977', 'NP', 'Nepal'],
  ['992', 'TJ', 'Tajikistan'],
  ['993', 'TM', 'Turkmenistan'],
  ['994', 'AZ', 'Azerbaijan'],
  ['995', 'GE', 'Georgia'],
  ['996', 'KG', 'Kyrgyzstan'],
  ['998', 'UZ', 'Uzbekistan'],
]);

/** @type {ReadonlyMap<string, {code: string, iso: string, country: string}>} */
export const CALLING_CODE_BY_CODE = new Map(
  CALLING_CODE_TABLE.map(([code, iso, country]) => [code, { code, iso, country }]),
);

/** @type {ReadonlyMap<string, ReadonlyArray<{code: string, iso: string, country: string}>>} */
export const CALLING_CODES_BY_ISO = (() => {
  const byIso = new Map();
  for (const [code, iso, country] of CALLING_CODE_TABLE) {
    const list = byIso.get(iso);
    const entry = { code, iso, country };
    if (list) list.push(entry);
    else byIso.set(iso, [entry]);
  }
  for (const list of byIso.values()) Object.freeze(list);
  return byIso;
})();

/**
 * Look up a calling code.
 * @param {string|number} code
 * @returns {{code: string, iso: string, country: string}|null}
 */
export function lookupCallingCode(code) {
  return CALLING_CODE_BY_CODE.get(String(code)) || null;
}

/**
 * Calling codes assigned to an ISO 3166-1 alpha-2 country code.
 * @param {string} iso
 * @returns {ReadonlyArray<{code: string, iso: string, country: string}>}
 */
export function callingCodesForIso(iso) {
  return CALLING_CODES_BY_ISO.get(String(iso).toUpperCase()) || [];
}

/**
 * Split a digit string into a calling code and national significant number.
 * The longest assigned prefix wins; within the NANP `+1242...` is `+1` with
 * national number `242...`, because no separate `124` code is assigned.
 *
 * @param {string} digits
 * @returns {{code: string, nationalNumber: string, iso: string, country: string}|null}
 */
export function splitCallingCode(digits) {
  const text = String(digits);
  for (const length of [3, 2, 1]) {
    if (text.length <= length) continue;
    const entry = CALLING_CODE_BY_CODE.get(text.slice(0, length));
    if (entry) return { ...entry, nationalNumber: text.slice(length) };
  }
  return null;
}
