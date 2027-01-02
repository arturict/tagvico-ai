// Words that models use in titles, tags and document types, for the language check
// of scripts/benchmark-filing.mjs. Words of the document itself are known anyway.
// A word may be in more than one language. Add what the benchmark prints with "?".

const list = (words) => new Set(words.split(/\s+/));

export const WORDS = {
  en: list(`account action advance agreement agreements amendment and announcement annual apartment appointment april arrears assessment assessments august
    authority automatic autumn balance bank based bill billing booking broadband broadbill building cafeteria calling car carpenter cello certificate
    change changes charge charges children closure collection communication community comprehensive consent construction consumption contract contribution
    core correspondence costs cover coverage currency date dated deadline debt december definitive demand dental direct documents due duration education
    electricity employee employment energy estimate event excursion expense expenses family february fee fees final finance financial fine fines first
    fitness fixed for form franc francs from full garage gas gasoline gym health healthcare heating home hours house household housing important income
    information installment instalment insurance internet invitation invoice item items january job july june labor labour late lease legal lesson lessons
    letter libraries library loan lunch maintenance march may meal medical meeting membership memo mobile monthly mortgage motor municipal music natural
    new notes notice notices notification notion november october offer optional our overdue overview painting parent parental parents payment pending per
    period phone plan policies policy premium preview pricing private property provisional public quarterly quotation quote receipt recurring refund
    registration reminder reminders renewal renewals rent rental rented repair repayment request residence residential return salary schedule schedules
    school second september service services sheet start statement structure student subscription summer swiss switzerland tax taxes telecommunication
    telecommunications telephone temporary tenancy tenant term terms the third threat time travel trip trips tuition unpaid update usage utilities utility
    vehicle vehicles warning water with work worker year yearly your`),
  de: list(`abbuchung abgabe abgaben abgeendet abo abonnement abrechnung abweichungsgründe aktionen aktivität alle als angebot angebote angepasst anmeldung
    anpassung anzeige april arbeit arbeiten arbeitgeber arbeitnehmer arbeitsvertrag auf auftrag august aus ausbau ausflug ausstellung austausch ausweis
    auto bau baumarkt baustellen baustoffe bauwesen bedingung beginn behörde bei beitrag berechneter bericht bescheid beschäftigung bestätigung betrag
    bewohnung bezug bildung brief briefe buch buchung das definitiv definitive definitiver dem den der des dezember die dienst dienstleistungen eigenheim
    ein eine einem einer einkommen einkommenssteuer einkommensteuer einladung einreichung elektrik eltern elternbrief elternmitteilung energie
    energieversorger energieversorgung erdgas ereignis erinnerung erklärung ermittlung fahrzeug familie februar finanzen forderung franchise frist fällig
    fälligkeit führung für gas gasversorger gebäude gebühr gebühren gefahrenandrohung geld gemeinde gesamt gesundheit gesundheitswesen grundversicherung
    handwerk handwerker haus haushalt heizung ihr ihre immobilie immobilien immobilienverwaltung inflation info information informationen
    informationsschreiben international internet jahr jahres januar juli juni kanton kinder klasse klassen kommunal kommunale kommunikation konto
    kontoverschreibung kosten kostenpflichtig kostenvoranschlag kraft krank krankenkasse krankenversicherung krankheit krankheitsversicherung kredit
    kreditursachenbuch kunde kundenservice kurs kündigung lager lagerausflug leistungen lohnfeststellung mahn mahnschein mahnschreiben mahnung mai mail
    malerarbeiten malerei meldung meldungspflicht messung miete mieten mieter mietrecht mietvertrag mietzahlung mietzins mit mitteilung mobilfunk
    mobilität modell monat monatsprämie märz nach nachweis nebenkosten neue neuemission neuer neues neuordnung nicht november nutzung objekt
    obligatorische offen offene offert offerte offerten ohne oktober pausale periode personal pflicht planung police policen policewechsel polizei polizeinreichung
    polizen polizenummer post preis preisänderung prämie prämien quittung rechnung rechnungen rechnungsabrechnung recht reinigung reise renovation
    renovierung reparatur resident richtpreis rück satz schreiben schrift schul schulausflug schulden schule schulisch schulveranstaltung schweiz
    schweizer selbstbehalt september sport steuer steuerbescheid steuererklärung steuern steuerveranlagung strom stromrechnung stromversorgung telefon
    telefonie telekom telekommunikation temporäre termin treppen treppenhaus umlage unbezahlt unbezahlte und untermietvertrag unternehmen ursachen
    veranlagung veranstaltung verbrauch verbraucher verbrauchsanzeige verbrauchsmessung verein verhältnis verlängerung vermietung vermögen verpflegung
    verpflichtung versand verschreibung versicherung versicherungen versicherungspolice versorger versorgung versorgungsunternehmen vertrag vertrags
    verwaltung verzug verzögert verzögerter verzögerung vom von wand wartung wasser wechsel wegen wesen wohn wohnbau wohnen wohnimmobilie wohnung wohnungs
    zahl zahlung zahlungen zahlungseingang zahlungserinnerung zahlungsverzug zeiten zeitraum ziel zum zur zweimalige zwischen zürich ändern änderung
    änderungen über`),
  fr: list(`abonnement acompte administratif administration affaires alimentation annuel annuelle annulation année août appartement assurance assurances
    automobile aux avec avenant avis avril bail bancaire bulletin calendrier cantine cantonal chantier charges chauffage chiffre circulaire civil civile
    collection commande communal communale communales communautaire commune communication consommation contrat contrôle convocation courante courrier
    cours créance créances dans date de dentaire dentiste dents des dette dettes devis document documents domestique droit du durée décembre déclaration
    déclarations décompte déjeuner délai délit eau eaux electricité enfant enfants entretien est estimation exceptionnelle facturation facture factures
    famille fermure finances financier financière fiscal fiscale fiscalité fixe fournitures frais février garantie gestion habitat habitation horaires
    hygiène immobilier immobilière immobilières impaye impayé impayée impayées impayés impôt impôts industrielle indéterminé indéterminée inflation
    information informations informative international invitation janvier juillet juin la le les lettre lieu locale locateur locatif location logement
    logements longue louer loyer loyers maison mars mensuel mensuelle mobilières mois mutation médical médicaux ménage ménages non note notification
    nouveau nouvelle novembre obligation octobre offre paiement paiements par parental parentale parents payer payé payée placements police polices pour
    premier prime privée proprietaire propriétaire prélèvement public publics publique publiques périodique rappel rebondissement relance remise rendez
    renouvellement renouvelé renouvelées rentrée responsabilité restauration revenu revenus risque risques règlement règlements résidence résidentiel
    résidentielle résiliation réunion réunions sanitaire sans santé scolaire scolaires scolarité septembre service services ses social sociale soins solde
    suisse sur tarifs taxation taxe taxes telecom transport travaux trimestre trimestriel trimestrielle téléphone une utilité utilités valeurs vous voyage
    échéance école éducation électricité énergie équipement`),
  it: list(`abbinamento abbonamenti abbonamento abitazione acconti acconto acqua affitto agosto alla alle amministrazione anno annuale annuali annuo aprile
    assicurativa assicurativo assicurazione assicurazioni attività auto automobile automobili avvisi avviso bolletta bollette casa cellulare cellulari
    center clienti club commerciale comunale comunali comune comuni comunicazione comunicazioni con condominio consumo contabile contanti conto contratti
    contratto contribuente contribuizione contributi contributo copertura costi costo dal dalla debiti debito degli dei del dell della delle di dicembre
    disdetta domestica domestiche edificio edilizia energia esercizio famiglia fattura fatturazione fatture febbraio finanza finanze finanziaria fiscale
    fiscali fiscalità fisco fisica fisico fissi fisso fitness futura gennaio gestione giugno gli immobile immobili immobiliare immobiliari impianti
    impiego imposta imposte incendio informale informazione informazioni inizio interna invio invito iscrizione lavori lavoro lettera locale locali luglio
    maggio manodopera mantenimento manutenzione manutenzioni marzo meccanica meccanico mensile mensili mezzi mobile mobili mobilità municipale municipali
    naturali nel nella non note notifica novembre nuova nuovi nuovo obblighi officina ottobre pagamenti pagamento pagare palestra palestrale palestre
    pareti parti per periodica periodico periodo polizza polizze preavviso preferenze premi premio prenotazione preventiva privata privato protezione
    provisionaria provisorio provvisoria provvisorio pubblica pubbliche pubblico pulizia quota quote rata rate rateali residenziale residenziali
    responsabilità ricevuta richiesta rinnovi rinnovo riparazione riparazioni ristrutturazione rivestimento rurale salute sanitaria scadenza scadenze
    scuola servizi servizio settembre sociale solare sollecito sostituzione spese sport sportiva sportive sportivi sportivo stabile stabili stabilità
    stato stima sul sulla sussidiari svizzera svizzero tassa tassazione tasse telecom telecomunicazione telecomunicazioni telefonia telefoniche telefonici
    telefonico telefono trasporti trasporto tributi trimestrale ufficiale una uno utenza utenze veicolare veicoli veicolo vendita verniciatura viaggio`)
};
