/**
 * Curated MCC/MNC data.
 *
 * The MCC rows cover the ITU country/territory assignments. The MNC rows are a
 * curated set of widely deployed networks, not a claim of exhaustive operator
 * coverage: any lookup returns `null` for an unknown pair, and callers decide
 * whether an unknown network is an error or simply another operator.
 *
 * MCC and MNC are strings, not numbers, because an MNC of `"01"` is different
 * from `"1"` and leading zeroes are significant on the wire.
 */

import { RadioFormatError } from '../errors.js';

/** @typedef {{mcc: string, iso: string, country: string}} MccEntry */
/** @typedef {{mcc: string, mnc: string, operator: string, country: string}} MncEntry */

/** @type {ReadonlyArray<MccEntry>} */
export const MCC_TABLE = Object.freeze([
  { mcc: '202', iso: 'GR', country: 'Greece' },
  { mcc: '204', iso: 'NL', country: 'Netherlands' },
  { mcc: '206', iso: 'BE', country: 'Belgium' },
  { mcc: '208', iso: 'FR', country: 'France' },
  { mcc: '212', iso: 'MC', country: 'Monaco' },
  { mcc: '213', iso: 'AD', country: 'Andorra' },
  { mcc: '214', iso: 'ES', country: 'Spain' },
  { mcc: '216', iso: 'HU', country: 'Hungary' },
  { mcc: '218', iso: 'BA', country: 'Bosnia and Herzegovina' },
  { mcc: '219', iso: 'HR', country: 'Croatia' },
  { mcc: '220', iso: 'RS', country: 'Serbia' },
  { mcc: '221', iso: 'XK', country: 'Kosovo' },
  { mcc: '222', iso: 'IT', country: 'Italy' },
  { mcc: '226', iso: 'RO', country: 'Romania' },
  { mcc: '228', iso: 'CH', country: 'Switzerland' },
  { mcc: '230', iso: 'CZ', country: 'Czechia' },
  { mcc: '231', iso: 'SK', country: 'Slovakia' },
  { mcc: '232', iso: 'AT', country: 'Austria' },
  { mcc: '234', iso: 'GB', country: 'United Kingdom' },
  { mcc: '235', iso: 'GB', country: 'United Kingdom' },
  { mcc: '238', iso: 'DK', country: 'Denmark' },
  { mcc: '240', iso: 'SE', country: 'Sweden' },
  { mcc: '242', iso: 'NO', country: 'Norway' },
  { mcc: '244', iso: 'FI', country: 'Finland' },
  { mcc: '246', iso: 'LT', country: 'Lithuania' },
  { mcc: '247', iso: 'LV', country: 'Latvia' },
  { mcc: '248', iso: 'EE', country: 'Estonia' },
  { mcc: '250', iso: 'RU', country: 'Russia' },
  { mcc: '255', iso: 'UA', country: 'Ukraine' },
  { mcc: '257', iso: 'BY', country: 'Belarus' },
  { mcc: '259', iso: 'MD', country: 'Moldova' },
  { mcc: '260', iso: 'PL', country: 'Poland' },
  { mcc: '262', iso: 'DE', country: 'Germany' },
  { mcc: '266', iso: 'GI', country: 'Gibraltar' },
  { mcc: '268', iso: 'PT', country: 'Portugal' },
  { mcc: '270', iso: 'LU', country: 'Luxembourg' },
  { mcc: '272', iso: 'IE', country: 'Ireland' },
  { mcc: '274', iso: 'IS', country: 'Iceland' },
  { mcc: '276', iso: 'AL', country: 'Albania' },
  { mcc: '278', iso: 'MT', country: 'Malta' },
  { mcc: '280', iso: 'CY', country: 'Cyprus' },
  { mcc: '282', iso: 'GE', country: 'Georgia' },
  { mcc: '283', iso: 'AM', country: 'Armenia' },
  { mcc: '284', iso: 'BG', country: 'Bulgaria' },
  { mcc: '286', iso: 'TR', country: 'Turkey' },
  { mcc: '288', iso: 'FO', country: 'Faroe Islands' },
  { mcc: '290', iso: 'GL', country: 'Greenland' },
  { mcc: '292', iso: 'SM', country: 'San Marino' },
  { mcc: '293', iso: 'SI', country: 'Slovenia' },
  { mcc: '294', iso: 'MK', country: 'North Macedonia' },
  { mcc: '295', iso: 'LI', country: 'Liechtenstein' },
  { mcc: '297', iso: 'ME', country: 'Montenegro' },
  { mcc: '302', iso: 'CA', country: 'Canada' },
  { mcc: '308', iso: 'PM', country: 'Saint Pierre and Miquelon' },
  { mcc: '310', iso: 'US', country: 'United States' },
  { mcc: '311', iso: 'US', country: 'United States' },
  { mcc: '312', iso: 'US', country: 'United States' },
  { mcc: '313', iso: 'US', country: 'United States' },
  { mcc: '314', iso: 'US', country: 'United States' },
  { mcc: '315', iso: 'US', country: 'United States' },
  { mcc: '316', iso: 'US', country: 'United States' },
  { mcc: '330', iso: 'PR', country: 'Puerto Rico' },
  { mcc: '332', iso: 'VI', country: 'US Virgin Islands' },
  { mcc: '334', iso: 'MX', country: 'Mexico' },
  { mcc: '338', iso: 'JM', country: 'Jamaica' },
  { mcc: '340', iso: 'GP', country: 'French Antilles' },
  { mcc: '342', iso: 'BB', country: 'Barbados' },
  { mcc: '344', iso: 'AG', country: 'Antigua and Barbuda' },
  { mcc: '346', iso: 'KY', country: 'Cayman Islands' },
  { mcc: '348', iso: 'VG', country: 'British Virgin Islands' },
  { mcc: '350', iso: 'BM', country: 'Bermuda' },
  { mcc: '352', iso: 'GD', country: 'Grenada' },
  { mcc: '354', iso: 'MS', country: 'Montserrat' },
  { mcc: '356', iso: 'KN', country: 'Saint Kitts and Nevis' },
  { mcc: '358', iso: 'LC', country: 'Saint Lucia' },
  { mcc: '360', iso: 'VC', country: 'Saint Vincent and the Grenadines' },
  { mcc: '362', iso: 'CW', country: 'Curaçao' },
  { mcc: '363', iso: 'AW', country: 'Aruba' },
  { mcc: '364', iso: 'BS', country: 'Bahamas' },
  { mcc: '365', iso: 'AI', country: 'Anguilla' },
  { mcc: '366', iso: 'DM', country: 'Dominica' },
  { mcc: '368', iso: 'CU', country: 'Cuba' },
  { mcc: '370', iso: 'DO', country: 'Dominican Republic' },
  { mcc: '372', iso: 'HT', country: 'Haiti' },
  { mcc: '374', iso: 'TT', country: 'Trinidad and Tobago' },
  { mcc: '376', iso: 'TC', country: 'Turks and Caicos Islands' },
  { mcc: '400', iso: 'AZ', country: 'Azerbaijan' },
  { mcc: '401', iso: 'KZ', country: 'Kazakhstan' },
  { mcc: '402', iso: 'BT', country: 'Bhutan' },
  { mcc: '404', iso: 'IN', country: 'India' },
  { mcc: '405', iso: 'IN', country: 'India' },
  { mcc: '406', iso: 'IN', country: 'India' },
  { mcc: '410', iso: 'PK', country: 'Pakistan' },
  { mcc: '412', iso: 'AF', country: 'Afghanistan' },
  { mcc: '413', iso: 'LK', country: 'Sri Lanka' },
  { mcc: '414', iso: 'MM', country: 'Myanmar' },
  { mcc: '415', iso: 'LB', country: 'Lebanon' },
  { mcc: '416', iso: 'JO', country: 'Jordan' },
  { mcc: '417', iso: 'SY', country: 'Syria' },
  { mcc: '418', iso: 'IQ', country: 'Iraq' },
  { mcc: '419', iso: 'KW', country: 'Kuwait' },
  { mcc: '420', iso: 'SA', country: 'Saudi Arabia' },
  { mcc: '421', iso: 'YE', country: 'Yemen' },
  { mcc: '422', iso: 'OM', country: 'Oman' },
  { mcc: '424', iso: 'AE', country: 'United Arab Emirates' },
  { mcc: '425', iso: 'IL', country: 'Israel' },
  { mcc: '426', iso: 'BH', country: 'Bahrain' },
  { mcc: '427', iso: 'QA', country: 'Qatar' },
  { mcc: '428', iso: 'MN', country: 'Mongolia' },
  { mcc: '429', iso: 'NP', country: 'Nepal' },
  { mcc: '430', iso: 'AE', country: 'United Arab Emirates' },
  { mcc: '431', iso: 'AE', country: 'United Arab Emirates' },
  { mcc: '432', iso: 'IR', country: 'Iran' },
  { mcc: '434', iso: 'UZ', country: 'Uzbekistan' },
  { mcc: '436', iso: 'TJ', country: 'Tajikistan' },
  { mcc: '437', iso: 'KG', country: 'Kyrgyzstan' },
  { mcc: '438', iso: 'TM', country: 'Turkmenistan' },
  { mcc: '440', iso: 'JP', country: 'Japan' },
  { mcc: '441', iso: 'JP', country: 'Japan' },
  { mcc: '450', iso: 'KR', country: 'South Korea' },
  { mcc: '452', iso: 'VN', country: 'Vietnam' },
  { mcc: '454', iso: 'HK', country: 'Hong Kong' },
  { mcc: '455', iso: 'MO', country: 'Macau' },
  { mcc: '456', iso: 'KH', country: 'Cambodia' },
  { mcc: '457', iso: 'LA', country: 'Laos' },
  { mcc: '460', iso: 'CN', country: 'China' },
  { mcc: '461', iso: 'CN', country: 'China' },
  { mcc: '466', iso: 'TW', country: 'Taiwan' },
  { mcc: '467', iso: 'KP', country: 'North Korea' },
  { mcc: '470', iso: 'BD', country: 'Bangladesh' },
  { mcc: '472', iso: 'MV', country: 'Maldives' },
  { mcc: '502', iso: 'MY', country: 'Malaysia' },
  { mcc: '505', iso: 'AU', country: 'Australia' },
  { mcc: '510', iso: 'ID', country: 'Indonesia' },
  { mcc: '514', iso: 'TL', country: 'East Timor' },
  { mcc: '515', iso: 'PH', country: 'Philippines' },
  { mcc: '520', iso: 'TH', country: 'Thailand' },
  { mcc: '525', iso: 'SG', country: 'Singapore' },
  { mcc: '528', iso: 'BN', country: 'Brunei' },
  { mcc: '530', iso: 'NZ', country: 'New Zealand' },
  { mcc: '536', iso: 'NR', country: 'Nauru' },
  { mcc: '537', iso: 'PG', country: 'Papua New Guinea' },
  { mcc: '539', iso: 'TO', country: 'Tonga' },
  { mcc: '540', iso: 'SB', country: 'Solomon Islands' },
  { mcc: '541', iso: 'VU', country: 'Vanuatu' },
  { mcc: '542', iso: 'FJ', country: 'Fiji' },
  { mcc: '543', iso: 'WF', country: 'Wallis and Futuna' },
  { mcc: '544', iso: 'AS', country: 'American Samoa' },
  { mcc: '545', iso: 'KI', country: 'Kiribati' },
  { mcc: '546', iso: 'NC', country: 'New Caledonia' },
  { mcc: '547', iso: 'PF', country: 'French Polynesia' },
  { mcc: '548', iso: 'CK', country: 'Cook Islands' },
  { mcc: '549', iso: 'WS', country: 'Samoa' },
  { mcc: '550', iso: 'FM', country: 'Micronesia' },
  { mcc: '551', iso: 'MH', country: 'Marshall Islands' },
  { mcc: '552', iso: 'PW', country: 'Palau' },
  { mcc: '553', iso: 'TV', country: 'Tuvalu' },
  { mcc: '555', iso: 'NU', country: 'Niue' },
  { mcc: '602', iso: 'EG', country: 'Egypt' },
  { mcc: '603', iso: 'DZ', country: 'Algeria' },
  { mcc: '604', iso: 'MA', country: 'Morocco' },
  { mcc: '605', iso: 'TN', country: 'Tunisia' },
  { mcc: '606', iso: 'LY', country: 'Libya' },
  { mcc: '607', iso: 'GM', country: 'Gambia' },
  { mcc: '608', iso: 'SN', country: 'Senegal' },
  { mcc: '609', iso: 'MR', country: 'Mauritania' },
  { mcc: '610', iso: 'ML', country: 'Mali' },
  { mcc: '611', iso: 'GN', country: 'Guinea' },
  { mcc: '612', iso: 'CI', country: 'Ivory Coast' },
  { mcc: '613', iso: 'BF', country: 'Burkina Faso' },
  { mcc: '614', iso: 'NE', country: 'Niger' },
  { mcc: '615', iso: 'TG', country: 'Togo' },
  { mcc: '616', iso: 'BJ', country: 'Benin' },
  { mcc: '617', iso: 'MU', country: 'Mauritius' },
  { mcc: '618', iso: 'LR', country: 'Liberia' },
  { mcc: '619', iso: 'SL', country: 'Sierra Leone' },
  { mcc: '620', iso: 'GH', country: 'Ghana' },
  { mcc: '621', iso: 'NG', country: 'Nigeria' },
  { mcc: '622', iso: 'TD', country: 'Chad' },
  { mcc: '623', iso: 'CF', country: 'Central African Republic' },
  { mcc: '624', iso: 'CM', country: 'Cameroon' },
  { mcc: '625', iso: 'CV', country: 'Cape Verde' },
  { mcc: '626', iso: 'ST', country: 'São Tomé and Príncipe' },
  { mcc: '627', iso: 'GQ', country: 'Equatorial Guinea' },
  { mcc: '628', iso: 'GA', country: 'Gabon' },
  { mcc: '629', iso: 'CG', country: 'Republic of the Congo' },
  { mcc: '630', iso: 'CD', country: 'Democratic Republic of the Congo' },
  { mcc: '631', iso: 'AO', country: 'Angola' },
  { mcc: '632', iso: 'GW', country: 'Guinea-Bissau' },
  { mcc: '633', iso: 'SC', country: 'Seychelles' },
  { mcc: '634', iso: 'SD', country: 'Sudan' },
  { mcc: '635', iso: 'RW', country: 'Rwanda' },
  { mcc: '636', iso: 'ET', country: 'Ethiopia' },
  { mcc: '637', iso: 'SO', country: 'Somalia' },
  { mcc: '638', iso: 'DJ', country: 'Djibouti' },
  { mcc: '639', iso: 'KE', country: 'Kenya' },
  { mcc: '640', iso: 'TZ', country: 'Tanzania' },
  { mcc: '641', iso: 'UG', country: 'Uganda' },
  { mcc: '642', iso: 'BI', country: 'Burundi' },
  { mcc: '643', iso: 'MZ', country: 'Mozambique' },
  { mcc: '645', iso: 'ZM', country: 'Zambia' },
  { mcc: '646', iso: 'MG', country: 'Madagascar' },
  { mcc: '647', iso: 'RE', country: 'Réunion' },
  { mcc: '648', iso: 'ZW', country: 'Zimbabwe' },
  { mcc: '649', iso: 'NA', country: 'Namibia' },
  { mcc: '650', iso: 'MW', country: 'Malawi' },
  { mcc: '651', iso: 'LS', country: 'Lesotho' },
  { mcc: '652', iso: 'BW', country: 'Botswana' },
  { mcc: '653', iso: 'SZ', country: 'Eswatini' },
  { mcc: '654', iso: 'KM', country: 'Comoros' },
  { mcc: '655', iso: 'ZA', country: 'South Africa' },
  { mcc: '657', iso: 'ER', country: 'Eritrea' },
  { mcc: '658', iso: 'SH', country: 'Saint Helena' },
  { mcc: '659', iso: 'SS', country: 'South Sudan' },
]);

/** @type {ReadonlyArray<MncEntry>} */
export const MNC_TABLE = Object.freeze([
  // North America
  { mcc: '302', mnc: '220', operator: 'Telus', country: 'Canada' },
  { mcc: '302', mnc: '610', operator: 'Bell', country: 'Canada' },
  { mcc: '302', mnc: '720', operator: 'Rogers', country: 'Canada' },
  { mcc: '302', mnc: '370', operator: 'Fido', country: 'Canada' },
  { mcc: '302', mnc: '490', operator: 'Freedom Mobile', country: 'Canada' },
  { mcc: '302', mnc: '780', operator: 'SaskTel', country: 'Canada' },
  { mcc: '310', mnc: '260', operator: 'T-Mobile', country: 'United States' },
  { mcc: '310', mnc: '410', operator: 'AT&T', country: 'United States' },
  { mcc: '311', mnc: '480', operator: 'Verizon', country: 'United States' },
  { mcc: '311', mnc: '580', operator: 'US Cellular', country: 'United States' },
  { mcc: '334', mnc: '020', operator: 'Telcel', country: 'Mexico' },
  { mcc: '334', mnc: '030', operator: 'Movistar', country: 'Mexico' },
  { mcc: '334', mnc: '050', operator: 'AT&T', country: 'Mexico' },
  // Europe
  { mcc: '204', mnc: '04', operator: 'Vodafone', country: 'Netherlands' },
  { mcc: '204', mnc: '08', operator: 'KPN', country: 'Netherlands' },
  { mcc: '204', mnc: '16', operator: 'T-Mobile', country: 'Netherlands' },
  { mcc: '206', mnc: '01', operator: 'Proximus', country: 'Belgium' },
  { mcc: '206', mnc: '10', operator: 'Orange', country: 'Belgium' },
  { mcc: '206', mnc: '20', operator: 'Base', country: 'Belgium' },
  { mcc: '208', mnc: '01', operator: 'Orange', country: 'France' },
  { mcc: '208', mnc: '10', operator: 'SFR', country: 'France' },
  { mcc: '208', mnc: '15', operator: 'Free', country: 'France' },
  { mcc: '208', mnc: '20', operator: 'Bouygues Telecom', country: 'France' },
  { mcc: '214', mnc: '01', operator: 'Vodafone', country: 'Spain' },
  { mcc: '214', mnc: '03', operator: 'Orange', country: 'Spain' },
  { mcc: '214', mnc: '07', operator: 'Movistar', country: 'Spain' },
  { mcc: '222', mnc: '01', operator: 'TIM', country: 'Italy' },
  { mcc: '222', mnc: '10', operator: 'Vodafone', country: 'Italy' },
  { mcc: '222', mnc: '50', operator: 'Iliad', country: 'Italy' },
  { mcc: '222', mnc: '88', operator: 'Wind Tre', country: 'Italy' },
  { mcc: '232', mnc: '01', operator: 'A1', country: 'Austria' },
  { mcc: '232', mnc: '03', operator: 'Magenta', country: 'Austria' },
  { mcc: '232', mnc: '05', operator: 'Drei', country: 'Austria' },
  { mcc: '234', mnc: '10', operator: 'O2', country: 'United Kingdom' },
  { mcc: '234', mnc: '15', operator: 'Vodafone', country: 'United Kingdom' },
  { mcc: '234', mnc: '20', operator: 'Three', country: 'United Kingdom' },
  { mcc: '234', mnc: '30', operator: 'EE', country: 'United Kingdom' },
  { mcc: '234', mnc: '33', operator: 'EE', country: 'United Kingdom' },
  { mcc: '238', mnc: '01', operator: 'TDC', country: 'Denmark' },
  { mcc: '238', mnc: '02', operator: 'Telenor', country: 'Denmark' },
  { mcc: '238', mnc: '06', operator: 'Three', country: 'Denmark' },
  { mcc: '238', mnc: '20', operator: 'Telia', country: 'Denmark' },
  { mcc: '240', mnc: '01', operator: 'Telia', country: 'Sweden' },
  { mcc: '240', mnc: '07', operator: 'Tele2', country: 'Sweden' },
  { mcc: '240', mnc: '08', operator: 'Telenor', country: 'Sweden' },
  { mcc: '242', mnc: '01', operator: 'Telenor', country: 'Norway' },
  { mcc: '242', mnc: '02', operator: 'Telia', country: 'Norway' },
  { mcc: '244', mnc: '05', operator: 'Elisa', country: 'Finland' },
  { mcc: '244', mnc: '12', operator: 'DNA', country: 'Finland' },
  { mcc: '244', mnc: '91', operator: 'Telia', country: 'Finland' },
  { mcc: '260', mnc: '01', operator: 'Plus', country: 'Poland' },
  { mcc: '260', mnc: '02', operator: 'T-Mobile', country: 'Poland' },
  { mcc: '260', mnc: '03', operator: 'Orange', country: 'Poland' },
  { mcc: '260', mnc: '06', operator: 'Play', country: 'Poland' },
  { mcc: '262', mnc: '01', operator: 'Telekom', country: 'Germany' },
  { mcc: '262', mnc: '02', operator: 'Vodafone', country: 'Germany' },
  { mcc: '262', mnc: '03', operator: 'O2', country: 'Germany' },
  { mcc: '268', mnc: '01', operator: 'Vodafone', country: 'Portugal' },
  { mcc: '268', mnc: '03', operator: 'NOS', country: 'Portugal' },
  { mcc: '268', mnc: '06', operator: 'MEO', country: 'Portugal' },
  { mcc: '272', mnc: '01', operator: 'Vodafone', country: 'Ireland' },
  { mcc: '272', mnc: '02', operator: 'Three', country: 'Ireland' },
  { mcc: '272', mnc: '03', operator: 'Eir', country: 'Ireland' },
  { mcc: '250', mnc: '01', operator: 'MTS', country: 'Russia' },
  { mcc: '250', mnc: '02', operator: 'MegaFon', country: 'Russia' },
  { mcc: '250', mnc: '11', operator: 'Yota', country: 'Russia' },
  { mcc: '250', mnc: '20', operator: 'Tele2', country: 'Russia' },
  { mcc: '250', mnc: '99', operator: 'Beeline', country: 'Russia' },
  { mcc: '255', mnc: '01', operator: 'Vodafone', country: 'Ukraine' },
  { mcc: '255', mnc: '03', operator: 'Kyivstar', country: 'Ukraine' },
  { mcc: '255', mnc: '06', operator: 'lifecell', country: 'Ukraine' },
  { mcc: '286', mnc: '01', operator: 'Turkcell', country: 'Turkey' },
  { mcc: '286', mnc: '02', operator: 'Vodafone', country: 'Turkey' },
  { mcc: '286', mnc: '03', operator: 'Türk Telekom', country: 'Turkey' },
  // Middle East and Africa
  { mcc: '420', mnc: '01', operator: 'STC', country: 'Saudi Arabia' },
  { mcc: '420', mnc: '03', operator: 'Mobily', country: 'Saudi Arabia' },
  { mcc: '420', mnc: '04', operator: 'Zain', country: 'Saudi Arabia' },
  { mcc: '424', mnc: '02', operator: 'Etisalat', country: 'United Arab Emirates' },
  { mcc: '424', mnc: '03', operator: 'du', country: 'United Arab Emirates' },
  { mcc: '425', mnc: '01', operator: 'Partner', country: 'Israel' },
  { mcc: '425', mnc: '02', operator: 'Cellcom', country: 'Israel' },
  { mcc: '425', mnc: '03', operator: 'Pelephone', country: 'Israel' },
  { mcc: '602', mnc: '01', operator: 'Orange', country: 'Egypt' },
  { mcc: '602', mnc: '02', operator: 'Vodafone', country: 'Egypt' },
  { mcc: '602', mnc: '03', operator: 'Etisalat', country: 'Egypt' },
  { mcc: '602', mnc: '04', operator: 'WE', country: 'Egypt' },
  { mcc: '621', mnc: '20', operator: 'Airtel', country: 'Nigeria' },
  { mcc: '621', mnc: '30', operator: 'MTN', country: 'Nigeria' },
  { mcc: '621', mnc: '50', operator: 'Glo', country: 'Nigeria' },
  { mcc: '621', mnc: '60', operator: '9mobile', country: 'Nigeria' },
  { mcc: '639', mnc: '02', operator: 'Safaricom', country: 'Kenya' },
  { mcc: '655', mnc: '01', operator: 'Vodacom', country: 'South Africa' },
  { mcc: '655', mnc: '02', operator: 'Telkom', country: 'South Africa' },
  { mcc: '655', mnc: '07', operator: 'Cell C', country: 'South Africa' },
  { mcc: '655', mnc: '10', operator: 'MTN', country: 'South Africa' },
  // Asia and Oceania
  { mcc: '404', mnc: '10', operator: 'Airtel', country: 'India' },
  { mcc: '404', mnc: '20', operator: 'Vodafone Idea', country: 'India' },
  { mcc: '404', mnc: '45', operator: 'Airtel', country: 'India' },
  { mcc: '405', mnc: '854', operator: 'Jio', country: 'India' },
  { mcc: '405', mnc: '857', operator: 'Jio', country: 'India' },
  { mcc: '440', mnc: '10', operator: 'NTT docomo', country: 'Japan' },
  { mcc: '440', mnc: '20', operator: 'SoftBank', country: 'Japan' },
  { mcc: '440', mnc: '50', operator: 'KDDI', country: 'Japan' },
  { mcc: '450', mnc: '05', operator: 'SK Telecom', country: 'South Korea' },
  { mcc: '450', mnc: '06', operator: 'LG U+', country: 'South Korea' },
  { mcc: '450', mnc: '08', operator: 'KT', country: 'South Korea' },
  { mcc: '454', mnc: '00', operator: 'CSL', country: 'Hong Kong' },
  { mcc: '454', mnc: '01', operator: 'China Mobile Hong Kong', country: 'Hong Kong' },
  { mcc: '454', mnc: '06', operator: 'SmarTone', country: 'Hong Kong' },
  { mcc: '460', mnc: '00', operator: 'China Mobile', country: 'China' },
  { mcc: '460', mnc: '01', operator: 'China Unicom', country: 'China' },
  { mcc: '460', mnc: '03', operator: 'China Telecom', country: 'China' },
  { mcc: '466', mnc: '01', operator: 'Chunghwa Telecom', country: 'Taiwan' },
  { mcc: '466', mnc: '89', operator: 'FarEasTone', country: 'Taiwan' },
  { mcc: '466', mnc: '97', operator: 'Taiwan Mobile', country: 'Taiwan' },
  { mcc: '505', mnc: '01', operator: 'Telstra', country: 'Australia' },
  { mcc: '505', mnc: '02', operator: 'Optus', country: 'Australia' },
  { mcc: '505', mnc: '03', operator: 'Vodafone', country: 'Australia' },
  { mcc: '530', mnc: '01', operator: 'Vodafone', country: 'New Zealand' },
  { mcc: '530', mnc: '05', operator: 'Spark', country: 'New Zealand' },
  { mcc: '530', mnc: '24', operator: '2degrees', country: 'New Zealand' },
  // South America
  { mcc: '724', mnc: '06', operator: 'Vivo', country: 'Brazil' },
  { mcc: '724', mnc: '10', operator: 'Vivo', country: 'Brazil' },
  { mcc: '724', mnc: '31', operator: 'Oi', country: 'Brazil' },
  { mcc: '724', mnc: '41', operator: 'TIM', country: 'Brazil' },
  { mcc: '730', mnc: '01', operator: 'Entel', country: 'Chile' },
  { mcc: '730', mnc: '02', operator: 'Movistar', country: 'Chile' },
  { mcc: '730', mnc: '03', operator: 'Claro', country: 'Chile' },
  { mcc: '732', mnc: '101', operator: 'Claro', country: 'Colombia' },
  { mcc: '732', mnc: '102', operator: 'Movistar', country: 'Colombia' },
  { mcc: '732', mnc: '103', operator: 'Tigo', country: 'Colombia' },
  { mcc: '722', mnc: '310', operator: 'Claro', country: 'Argentina' },
  { mcc: '722', mnc: '330', operator: 'Movistar', country: 'Argentina' },
  { mcc: '722', mnc: '340', operator: 'Personal', country: 'Argentina' },
  { mcc: '716', mnc: '10', operator: 'Claro', country: 'Peru' },
  { mcc: '716', mnc: '17', operator: 'Movistar', country: 'Peru' },
  { mcc: '716', mnc: '20', operator: 'Entel', country: 'Peru' },
]);

/** @type {ReadonlyMap<string, MccEntry>} */
export const MCC_BY_CODE = new Map(MCC_TABLE.map((entry) => [entry.mcc, entry]));

/** @type {ReadonlyMap<string, MncEntry>} */
export const MNC_BY_KEY = new Map(
  MNC_TABLE.map((entry) => [`${entry.mcc}${entry.mnc}`, entry]),
);

/** @type {ReadonlyMap<string, ReadonlyArray<MncEntry>>} */
export const MNC_BY_MCC = (() => {
  const byMcc = new Map();
  for (const entry of MNC_TABLE) {
    const list = byMcc.get(entry.mcc);
    if (list) list.push(entry);
    else byMcc.set(entry.mcc, [entry]);
  }
  for (const list of byMcc.values()) Object.freeze(list);
  return byMcc;
})();

/**
 * Normalize an MCC or MNC to its canonical digit string.
 * @param {string|number} value
 * @param {string} field
 * @returns {string}
 */
function digits(value, field) {
  const text = String(value);
  if (!/^[0-9]+$/.test(text)) {
    throw new RadioFormatError(`${field} must contain only digits`, { field, value });
  }
  return text;
}

/**
 * Look up an MCC.
 * @param {string|number} mcc
 * @returns {MccEntry|null}
 */
export function lookupMcc(mcc) {
  return MCC_BY_CODE.get(digits(mcc, 'mcc')) || null;
}

/**
 * Look up an MNC within an MCC. MNC must include leading zeroes (`"01"`).
 * @param {string|number} mcc
 * @param {string|number} mnc
 * @returns {MncEntry|null}
 */
export function lookupMnc(mcc, mnc) {
  return MNC_BY_KEY.get(`${digits(mcc, 'mcc')}${digits(mnc, 'mnc')}`) || null;
}

/**
 * Every curated MNC for an MCC, in table order.
 * @param {string|number} mcc
 * @returns {ReadonlyArray<MncEntry>}
 */
export function mncCandidates(mcc) {
  return MNC_BY_MCC.get(digits(mcc, 'mcc')) || [];
}

/**
 * Candidate MNC lengths for an IMSI prefix. The curated table is consulted
 * first (three-digit match wins), then the caller's default is used.
 * @param {string} mcc
 * @param {string} rest digits after the MCC
 * @param {number} [fallback]
 * @returns {number}
 */
export function inferMncLength(mcc, rest, fallback = 2) {
  const key = digits(mcc, 'mcc') + String(rest);
  for (const length of [3, 2]) {
    if (key.length >= 3 + length && MNC_BY_KEY.has(key.slice(0, 3 + length))) {
      return length;
    }
  }
  return fallback;
}

/**
 * Format a PLMN as `MCC-MNC`.
 * @param {string|number} mcc
 * @param {string|number} mnc
 * @returns {string}
 */
export function formatPlmn(mcc, mnc) {
  return `${digits(mcc, 'mcc')}-${digits(mnc, 'mnc')}`;
}

/**
 * Parse `MCC-MNC`, `MCC/MNC` or `MCC MNC`.
 * @param {string} text
 * @param {{mncLength?: number}} [options]
 * @returns {{mcc: string, mnc: string, plmn: string, country: MccEntry|null, operator: MncEntry|null}}
 */
export function parsePlmn(text, options = {}) {
  const match = /^\s*([0-9]{3})\s*[-\s/]?\s*([0-9]{2,3})\s*$/.exec(String(text));
  if (!match) {
    throw new RadioFormatError('PLMN must be formatted as MCC-MNC', { field: 'plmn', value: text });
  }
  const mcc = match[1];
  let mnc = match[2];
  if (options.mncLength === 2 && mnc.length === 3) mnc = mnc.slice(0, 2);
  if (options.mncLength === 3 && mnc.length === 2) {
    throw new RadioFormatError('MNC must be three digits', { field: 'mnc', value: mnc });
  }
  return {
    mcc,
    mnc,
    plmn: formatPlmn(mcc, mnc),
    country: lookupMcc(mcc),
    operator: lookupMnc(mcc, mnc),
  };
}
