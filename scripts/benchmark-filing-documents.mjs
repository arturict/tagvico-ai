// Made-up documents for scripts/benchmark-filing.mjs. The letters, people and
// numbers are invented. The names of senders and towns are made-up words on
// purpose: a web search for them on 1 January 2027 found no such company, school
// or town. Names that only sound invented often exist, so search for new ones.
//
// - `sender`: any of these names counts, with or without the legal form.
// - `type`: kinds that count, in any language (see KINDS in the benchmark).
// - `date`: the date of issue. `null` means the document has none, so the right
//   answer is no usable date. A list means that each of them is defensible.
// - `heldBack`: not for tuning a prompt. Look at these only to check a change
//   that is already finished. Once you have tuned on them, write new ones.

export const DOCUMENTS = [
  {
    id: 'de-electricity-bill', language: 'de', sender: ['Elektrizitätswerk Musterthal'], type: ['invoice'], date: '2026-08-07',
    text: `Elektrizitätswerk Musterthal AG
Talstrasse 4, 9999 Musterthal
Kundendienst 000 000 00 00

Frau Petra Beispiel
Hauptstrasse 12
9999 Musterthal

Rechnung August 2026
Rechnungsnummer 2026-081-4471
Rechnungsdatum: 07.08.2026
Kundennummer 100 482
Verbrauchsperiode 01.07.2026 - 31.07.2026

Zählerstand alt 18 402 kWh / neu 18 714 kWh
Energie Hochtarif 198 kWh zu 14.20 Rp.      CHF 28.12
Energie Niedertarif 114 kWh zu 11.60 Rp.    CHF 13.22
Netznutzung                                 CHF 31.40
Grundgebühr                                 CHF  9.00
Mehrwertsteuer 8.1 %                        CHF  6.62
Total                                       CHF 88.36

Zahlbar bis 06.09.2026 mit beiliegendem Einzahlungsschein.
Besten Dank für Ihr Vertrauen.`
  },
  {
    id: 'de-health-premium', language: 'de', sender: ['Bergwind Krankenkasse'], type: ['policy'], date: '2026-10-12',
    text: `Bergwind Krankenkasse
Postfach, 9990 Obermusterwil

Herrn Jonas Muster
Lindenweg 3
9999 Musterthal

Obermusterwil, 12. Oktober 2026

Ihre Versicherungspolice 2027

Sehr geehrter Herr Muster

Mit diesem Schreiben erhalten Sie Ihre neue Police. Sie ist gültig ab 1. Januar 2027 und ersetzt alle früheren Ausgaben.

Obligatorische Krankenpflegeversicherung, Modell Hausarzt
Franchise CHF 1'500.00
Monatsprämie bisher CHF 318.40, neu CHF 334.90
Zusatzversicherung Spital halbprivat CHF 41.20 im Monat

Möchten Sie die Franchise ändern, muss uns Ihre Mitteilung bis am 30. November 2026 vorliegen.

Freundliche Grüsse
Bergwind Krankenkasse
Abteilung Verträge`
  },
  {
    id: 'de-tax-assessment', language: 'de', sender: ['Steuerverwaltung Musterthal', 'Steuerverwaltung', 'Gemeinde Musterthal', 'Gemeinde Musterthal Steuerverwaltung'], type: ['tax'], date: '2026-05-19',
    text: `Gemeinde Musterthal
Steuerverwaltung
Dorfplatz 1, 9999 Musterthal

Definitive Veranlagung 2025
Kantons- und Gemeindesteuern

Steuerpflichtige: Beispiel Petra, Registernummer 77.104.220
Versanddatum: 19.05.2026
Steuerperiode: 01.01.2025 - 31.12.2025

                       deklariert     veranlagt
Einkünfte              CHF 71'300     CHF 71'300
Berufskosten           CHF  4'900     CHF  3'200
Steuerbares Einkommen  CHF 58'100     CHF 59'800
Steuerbares Vermögen   CHF 22'000     CHF 22'000

Geschuldeter Steuerbetrag CHF 6'418.55

Begründung der Abweichung: Die Kosten für auswärtige Verpflegung wurden auf die Pauschale gekürzt.

Rechtsmittel: Gegen diese Veranlagung kann innert 30 Tagen schriftlich Einsprache erhoben werden.`
  },
  {
    id: 'de-rent-reminder-ocr', language: 'de', sender: ['Immobilien Sonnquast', 'Immobi1ien Sonnquast'], type: ['reminder'], date: '2026-03-16',
    text: `lmmobilien Sonnquast GmbH
Immobilien Sonnquast GmbH . Bahnh0fstrasse 20 . 9999 Musterthal

Musterthal, l6.03.2026

2. Mahnung  -  Mietzins März 2O26

Sehr geehrte Mieterin, sehr geehrter Mi eter

Le ider haben wir f ür das Mietobjekt 3.5-Zimmer-Wohnung, Lindenweg 3, 2. OG links, den
Mietz1ns von CHF 1'64O.OO, fällig am 0l.03.2026, noch nicht erhalten. Auch unsere
Zahlungser innerung vom 06.O3.2026 blieb ohne Antw0rt.

Offener Betrag          CHF 1'640.00
Mahngebühr              CHF    25.00
T0tal                   CHF 1'665.00

Wir bitten S ie, den Betrag innert l0 Tagen zu überweisen. Andernf alls müssen wir
rechtliche Schritte einleiten.

Mit freundl ichen Grüssen
Verwa1tung`
  },
  {
    id: 'de-school-trip', language: 'de', sender: ['Primarschule Quarzacker', 'Schule Quarzacker'], type: ['letter'], date: '2026-04-27',
    text: `Primarschule Quarzacker, Musterthal
Klasse 5b

27. April 2026

Klassenlager im Juni: Informationen und Anmeldung

Liebe Eltern

Vom 15. bis 19. Juni 2026 fährt die Klasse 5b ins Lager nach Hintermusterwald. Wir wandern, kochen zusammen und besuchen ein Bergwerk.

Kosten: CHF 160.00 pro Kind. Darin enthalten sind Reise, Unterkunft und Essen.
Mitbringen: Schlafsack, Regenjacke, gute Schuhe, Taschenlampe.

Bitte geben Sie den unterschriebenen Abschnitt Ihrem Kind bis am 15. Mai 2026 mit in die Schule. Teilen Sie uns auch mit, ob Ihr Kind Medikamente braucht.

Am Elternabend vom 11. Mai beantworten wir gerne Ihre Fragen.

Freundliche Grüsse
Die Klassenlehrerin`
  },
  {
    id: 'de-craftsman-no-date', language: 'de', sender: ['Malerei Klecksolin'], type: ['offer'], date: null,
    text: `Malerei Klecksolin
Inhaber: Familie Exempel
Werkstattgasse 8, 9999 Musterthal

Offerte für Malerarbeiten im Treppenhaus

Objekt: Mehrfamilienhaus Lindenweg 3

Pos. 1  Wände abdecken, Risse ausbessern, schleifen      ca. CHF   900.-
Pos. 2  Wände zweimal streichen, weiss matt              ca. CHF 2'300.-
Pos. 3  Geländer entrosten und lackieren                 nach Aufwand
Pos. 4  Entsorgung                                       inbegriffen

Richtpreis: zwischen CHF 3'200.- und CHF 3'900.-, je nach Zustand des Untergrunds.
Der genaue Betrag steht erst nach einer Besichtigung fest.

Ausführung: nach Absprache, etwa zwei Wochen nach Ihrer Zusage.
Diese Offerte ist drei Monate gültig.`
  },
  {
    id: 'fr-water-bill', language: 'fr', sender: ['Services Industriels de Valmorinet', 'Services Industriels Valmorinet'], type: ['invoice'], date: '2026-07-02',
    text: `Services Industriels de Valmorinet
Rue du Lavoir 7, 9980 Valmorinet

Madame Claire Exemple
Chemin des Tilleuls 15
9980 Valmorinet

Facture n° 55-20931
Date de facture : 2 juillet 2026
Période de consommation : du 1er avril au 30 juin 2026

Eau potable         31 m3 à 2.10      CHF  65.10
Taxe d'épuration    31 m3 à 1.75      CHF  54.25
Abonnement trimestriel                CHF  24.00
TVA 2.6 %                             CHF   3.73
Montant total à payer                 CHF 147.08

Payable jusqu'au 1er août 2026.
Votre consommation a augmenté de 12 % par rapport au trimestre précédent. Pensez à vérifier vos robinets.`
  },
  {
    id: 'fr-home-insurance', language: 'fr', sender: ['Assurances Lunavoile', 'Lunavoile'], type: ['policy', 'letter'], date: '2026-09-21',
    text: `Assurances Lunavoile SA
Service clientèle
Case postale, 9981 Port-Exemple

Port-Exemple, le 21 septembre 2026

Monsieur Luc Modèle
Chemin des Tilleuls 9
9980 Valmorinet

Renouvellement de votre assurance ménage, police n° 800.412.7

Cher Monsieur,

Votre contrat d'assurance ménage et responsabilité civile se renouvelle le 1er janvier 2027 pour une durée d'un an.

Somme assurée : CHF 65'000.00
Franchise vol et dégâts d'eau : CHF 200.00
Prime annuelle : CHF 287.60

Vous n'avez rien à faire. Si vous souhaitez résilier le contrat, votre lettre doit nous parvenir au plus tard le 30 septembre 2026.

Nous vous remercions de votre confiance.`
  },
  {
    id: 'fr-dentist-reminder-ocr', language: 'fr', sender: ['Cabinet dentaire Molarive'], type: ['reminder'], date: '2026-02-11',
    text: `Cab inet dentaire Molarive
Cabinet dentaire Mo1arive, Avenue de la Gare l8, 9980 Valmorinet

Va1morinet, le 11 févr ier 2O26

PREM IER RAPPEL

Madame,

Sauf erreur de n0tre part, la facture n° 3O118 du 19 décembre 2O25 concernant un
détartrage et un contrô1e annuel reste impayée à ce j our.

Montant de la facture     CHF 214.5O
Frais de rappel           CHF   O.OO
Solde dû                  CHF 2l4.50

Nous vous pr ions de bien vouloir rég1er ce montant dans les 10 jours. Si v0us avez
payé entre-temps, veui11ez ne pas tenir compte de cette lettre.

Le secrétar iat`
  },
  {
    id: 'fr-lease', language: 'fr', sender: ['Régie Tuilombre', 'Tuilombre'], type: ['contract'], date: '2026-01-28',
    text: `CONTRAT DE BAIL À LOYER

Bailleur : Régie Tuilombre Sàrl, Quai Neuf 2, 9981 Port-Exemple
Locataire : Madame Claire Exemple

1. Objet : appartement de 2,5 pièces au 3e étage, Chemin des Tilleuls 15, Valmorinet, avec une cave.
2. Début du bail : 1er avril 2026. Le bail est conclu pour une durée indéterminée.
3. Loyer mensuel net CHF 1'180.00, acompte de charges CHF 140.00, total CHF 1'320.00, payable d'avance le premier de chaque mois.
4. Garantie : trois mois de loyer net, soit CHF 3'540.00.
5. Résiliation : trois mois d'avance pour la fin d'un mois, sauf décembre.
6. Les animaux domestiques sont admis avec l'accord écrit du bailleur.

Fait en deux exemplaires à Port-Exemple, le 28 janvier 2026.

Le bailleur                         La locataire`
  },
  {
    id: 'it-phone-bill', language: 'it', sender: ['Telefonia Montequaderno'], type: ['invoice'], date: '2026-06-05',
    text: `Telefonia Montequaderno SA
Via della Posta 11, 9970 Montequaderno

Egregio Signor Paolo Esempio
Via dei Castagni 6
9970 Montequaderno

Fattura n. TM-660218
Data della fattura: 05.06.2026
Periodo: 01.05.2026 - 31.05.2026

Abbonamento mobile Famiglia               CHF 49.00
Internet casa 500 Mbit/s                  CHF 54.00
Chiamate verso l'estero, 14 minuti        CHF  6.30
Sconto fedeltà                            CHF -5.00
IVA 8.1 % inclusa                         CHF  7.81
Totale da pagare                          CHF 104.30

Termine di pagamento: 05.07.2026
Può pagare con la polizza di versamento allegata oppure con addebito diretto.`
  },
  {
    id: 'it-tax-instalment', language: 'it', sender: ['Ufficio delle contribuzioni Montequaderno', 'Ufficio delle contribuzioni', 'Comune di Montequaderno', 'Comune di Montequaderno Ufficio delle contribuzioni'], type: ['tax', 'invoice'], date: '2026-03-10',
    text: `Comune di Montequaderno
Ufficio delle contribuzioni

Montequaderno, 10 marzo 2026

Imposta comunale 2026: richiesta di acconto

Contribuente: Giulia Esempio
Numero di controllo: 440.19.832

Gentile Signora,

in base all'ultima tassazione definitiva abbiamo calcolato l'acconto per l'anno 2026.

Prima rata, scadenza 30 aprile 2026      CHF 610.00
Seconda rata, scadenza 30 giugno 2026    CHF 610.00
Terza rata, scadenza 31 agosto 2026      CHF 610.00

Se il Suo reddito è cambiato in modo importante, può chiedere una modifica degli acconti entro 30 giorni.

Cordiali saluti
Ufficio delle contribuzioni`
  },
  {
    id: 'it-gym-contract', language: 'it', sender: ['Palestra Forzarella', 'Forzarella'], type: ['contract'], date: '2026-09-04',
    text: `PALESTRA FORZARELLA
Via del Mulino 3, 9970 Montequaderno

Contratto di abbonamento annuale

Cliente: Marco Modello
Abbonamento: Completo, con corsi e sauna
Inizio: 15 settembre 2026
Durata: 12 mesi, con rinnovo automatico per altri 12 mesi
Quota: CHF 69.00 al mese, prima mensilità gratuita
Tassa di iscrizione: CHF 50.00

La disdetta deve arrivare per iscritto almeno due mesi prima della fine del contratto. In caso di malattia o infortunio l'abbonamento può essere sospeso con un certificato medico.

Montequaderno, 04.09.2026

Firma del cliente                 Firma della palestra`
  },
  {
    id: 'en-internet-bill', language: 'en', sender: ['Larkfenby Broadband'], type: ['invoice'], date: '2026-04-03',
    text: `Larkfenby Broadband Ltd
Unit 4, Mill Yard, Larkfenby XX1 1XX

Mr Tom Sample
22 Orchard Row
Larkfenby XX1 2XX

Your bill for April 2026
Bill number LB-7719034
Bill date: 3 April 2026
Account 5500 1182

Fibre 200 monthly charge, 1 April to 30 April   £31.00
Evening calls add-on                             £6.50
Calls outside your plan                          £1.84
VAT at 20%                                       £7.87
Total due                                       £47.21

We will collect this amount by Direct Debit on or after 17 April 2026.
Your minimum term ends on 9 November 2026.`
  },
  {
    id: 'en-car-insurance', language: 'en', sender: ['Harbourquill Motor Insurance', 'Harbourquill'], type: ['policy'], date: '2026-11-02',
    text: `Harbourquill Motor Insurance
PO Box 12, Harbourquill XX9 9XX

2 November 2026

Ms Ellen Sample
5 Chapel Lane
Larkfenby XX1 3XX

CERTIFICATE AND SCHEDULE OF MOTOR INSURANCE
Policy number HG/331/80425

Dear Ms Sample,

Thank you for renewing with us. This schedule replaces the previous one.

Vehicle: small hatchback, 2021
Cover: Comprehensive
Period of cover: 00:01 on 20 November 2026 to 23:59 on 19 November 2027
Voluntary excess: £250
No claims discount: 6 years
Annual premium including tax: £412.90

Please check that all the details are correct and tell us about any changes within 14 days.`
  },
  {
    id: 'en-library-reminder-vague', language: 'en', sender: ['Larkfenby Community Library', 'Larkfenby Library'], type: ['reminder'], date: null,
    text: `LARKFENBY COMMUNITY LIBRARY

FINAL REMINDER - OVERDUE ITEMS

Dear borrower,

Our records show that the following items have not been returned:

  The Clockmaker's Garden       due back three weeks ago
  Bread for Beginners           due back three weeks ago

The charge so far is about £4 to £5 and grows by 10p for each item and day. We can only tell you the exact amount at the desk.

If the items are not returned by the end of the month we will charge you for new copies, and your card will be blocked until the account is settled.

If you have returned them in the last few days, please ignore this letter.

The Library Team`
  },

  // Held back from here on.
  {
    id: 'de-gas-bill-held', language: 'de', heldBack: true, sender: ['Stadtwerke Musterneufeld'], type: ['invoice'], date: '2026-02-04',
    text: `Stadtwerke Musterneufeld GmbH
Am Wasserturm 1, 00000 Musterneufeld

Herrn Karl Exempel
Gartenstraße 40
00000 Musterneufeld

Jahresabrechnung Erdgas 2025
Rechnungs-Nr. 9002-55731
Datum: 04.02.2026
Vertragskonto 300 771 902
Abrechnungszeitraum 01.01.2025 bis 31.12.2025

Verbrauch 11.204 kWh
Arbeitspreis 9,80 ct/kWh            1.097,99 EUR
Grundpreis 12 Monate                  142,80 EUR
Summe brutto                        1.240,79 EUR
Abzüglich geleistete Abschläge     -1.188,00 EUR
Nachzahlung                            52,79 EUR

Den Betrag buchen wir am 20.02.2026 von Ihrem Konto ab.
Ihr neuer monatlicher Abschlag ab März beträgt 105,00 EUR.`
  },
  {
    id: 'de-employment-contract-held', language: 'de', heldBack: true, sender: ['Holzbau Tannquist', 'Tannquist'], type: ['contract'], date: '2026-06-22',
    text: `Arbeitsvertrag

zwischen Holzbau Tannquist AG, Sägeweg 2, 9998 Mustertann (Arbeitgeberin)
und Jonas Muster, Lindenweg 3, 9999 Musterthal (Arbeitnehmer)

Funktion: Zimmermann, Pensum 100 %
Stellenantritt: 1. September 2026
Probezeit: 3 Monate
Arbeitszeit: 42 Stunden pro Woche
Bruttolohn: CHF 5'750.00 pro Monat, 13 Mal im Jahr
Ferien: 25 Tage im Kalenderjahr
Kündigungsfrist nach der Probezeit: 2 Monate auf Monatsende

Im Übrigen gelten das Gesetz und das Personalreglement, das der Arbeitnehmer erhalten hat.

Mustertann, 22. Juni 2026

Die Arbeitgeberin                      Der Arbeitnehmer`
  },
  {
    id: 'de-phone-reminder-ocr-held', language: 'de', heldBack: true, sender: ['Funknetz Alpquarz'], type: ['reminder'], date: '2026-09-23',
    text: `Funknetz A1pquarz AG
Funknetz Alpquarz AG, Kundenbuchhaltung, Postf ach, 9997 Musterseeblick

Musterseeblick, 23. Sept ember 2O26

Zahlungser innerung

Kundennummer 88l 204 7

Guten T ag

Für die fo1gende Rechnung ist bei uns noch ke ine Zahlung eingegangen:

Rechnung vom O4.08.2026, fä1lig am 03.O9.2026      CHF 72.9O

Vie1leicht ist sie untergegangen. Bitte überweisen Sie den B etrag in den nächsten
7 Tagen. Danach müssen wir eine Gebühr von CHF 30.OO verrechnen und können Ihr
Mobiltelef on sperren.

Haben Sie schon bezah1t? Dann ist dieses Schreiben gegenstands1os.

Ihr Kundend ienst`
  },
  {
    id: 'fr-school-held', language: 'fr', heldBack: true, sender: ['École primaire des Mirabelines', 'École des Mirabelines'], type: ['letter'], date: '2026-08-31',
    text: `École primaire des Mirabelines
Direction
9980 Valmorinet

Valmorinet, le 31 août 2026

Réunion de parents et horaires de la cantine

Chers parents,

La nouvelle année scolaire a bien commencé. Nous vous invitons à la réunion de parents le jeudi 17 septembre 2026 à 19 h 30 dans la salle de gymnastique.

À partir du 7 septembre, la cantine est ouverte de 11 h 45 à 13 h 30. Un repas coûte CHF 9.00. Merci d'inscrire votre enfant au moins deux jours à l'avance et de nous signaler les allergies.

L'école sera fermée le lundi 21 septembre.

Avec nos meilleures salutations
La directrice`
  },
  {
    id: 'fr-tax-held', language: 'fr', heldBack: true, sender: ['Administration fiscale de Valmorinet', 'Administration fiscale', 'Commune de Valmorinet', 'Commune de Valmorinet Administration fiscale'], type: ['tax'], date: '2026-06-09',
    text: `Commune de Valmorinet
Administration fiscale

Avis de taxation 2025
Notifié le 9 juin 2026

Contribuable : Luc Modèle
N° de contribuable : 61.882.04

Revenu brut déclaré                    CHF 82'400
Déductions admises                     CHF 17'950
Revenu imposable                       CHF 64'450
Fortune imposable                      CHF 12'000

Impôt communal et cantonal dû          CHF 7'902.35
Acomptes déjà versés                   CHF 7'500.00
Solde en notre faveur                  CHF   402.35

Le solde est payable jusqu'au 9 juillet 2026. Une réclamation écrite peut être déposée dans les 30 jours suivant la notification.`
  },
  {
    id: 'it-building-insurance-held', language: 'it', heldBack: true, sender: ['Assicurazioni Trevallina', 'Trevallina'], type: ['policy', 'invoice'], date: '2026-12-01',
    text: `Assicurazioni Trevallina SA
Casella postale, 9971 Ponte Esempio

Ponte Esempio, 1° dicembre 2026

Gentile Signora Giulia Esempio
Via dei Castagni 20
9970 Montequaderno

Polizza stabili n. 27.440.118: premio 2027

Gentile Signora,

Le inviamo il premio annuale per l'assicurazione del Suo stabile contro incendio, acqua e danni della natura.

Somma assicurata: CHF 540'000.00
Franchigia: CHF 500.00
Premio dal 01.01.2027 al 31.12.2027: CHF 698.20

La preghiamo di pagare l'importo entro il 31 dicembre 2026. In caso di vendita dello stabile La preghiamo di informarci subito.

Distinti saluti`
  },
  {
    id: 'it-garage-vague-held', language: 'it', heldBack: true, sender: ['Autofficina Bullonera'], type: ['invoice', 'offer'], date: ['2026-05-08', null],
    text: `Autofficina Bu1lonera
Autofficina Bullonera di Modello & figli, Via Cantonale 77, Montequaderno

Ricevuta / conto provvis0rio

Veicolo: utilitaria grigia, km 84'2OO circa
Entrata in offi cina: ven. 8 magg io 2026

Cambio olio e fi1tro                     CHF 145.—
Pastiglie freni anteriori                CHF 210.— (?)
Manodopera                               2 o 3 ore a CHF 110.—
Gomme: da verifi care

Totale provvisorio: CHF 575.— / 685.—
Importo defin itivo da confermare al ritiro.

Pagamento in contanti o con carta.`
  },
  {
    id: 'en-tuition-contract-held', language: 'en', heldBack: true, sender: ['Brightquaver Music School', 'Brightquaver'], type: ['contract', 'letter'], date: '2026-08-14',
    text: `Brightquaver Music School
The Old Chapel, Brightquaver XX4 4XX

Lesson agreement for the autumn term

14 August 2026

Pupil: Amy Sample
Parent or guardian: Ellen Sample
Instrument: cello, 30 minutes each week
First lesson: Tuesday 8 September 2026
Last lesson: Tuesday 8 December 2026 (no lesson in half-term week)
Fee: £18.50 per lesson, 13 lessons, £240.50 in total, payable before the first lesson

Lessons missed by the pupil are not refunded. If the teacher is ill, the lesson is given later or the fee is returned. To stop lessons, please give us half a term's notice in writing.

Signed for the school                    Signed by the parent or guardian`
  }
];
