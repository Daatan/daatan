import { getContactEmail } from '@/lib/branding'
import CookieSettingsLink from '@/components/CookieSettingsLink'
import LegalMeta from '../LegalMeta'
import { MINIMUM_AGE } from '../version'

const H2 = 'text-xl font-semibold text-white mb-3'

export default function PrivacyContentEo() {
  const email = getContactEmail()
  return (
    <>
      <p className="text-sm italic">Ĉi tio estas traduko por oportuneco; juran forton havas la angla versio.</p>
      <LegalMeta label="Laste ĝisdatigita" />
      <section>
        <h2 className={H2}>1. Kiuj ni estas</h2>
        <p>
          DAATAN (daatan.com) funkciigas ĉi tiun platformon kaj respondecas pri la traktado de viaj personaj datumoj (controller). Kontakto: {email}.
        </p>
      </section>

      <section>
        <h2 className={H2}>2. Informoj, kiujn ni kolektas</h2>
        <ul className="list-disc ms-6 mt-2 space-y-1">
          <li>Kontaj datumoj: via retadreso, nomo kaj profilbildo el ensaluto per Google aŭ GitHub, aŭ la retadreso, nomo kaj salita pasvorta haketaĵo, se vi registriĝas per pasvorto.</li>
          <li>Enhavo, kiun vi kreas: prognozoj, engaĝiĝoj (vetoj), komentoj kaj viaj rezultantaj poentaroj.</li>
          <li>Sciigaj datumoj: abonoj de web-push kaj identigiloj de Telegram, nur se vi ŝaltas tiujn sciigojn.</li>
          <li>Analizo de uzado: paĝvidoj kaj interna konta identigilo (neniam via retadreso) sendataj al Google Analytics. En EU/EEA, Britio kaj Svislando nur post via akcepto; aliloke defaŭlte, kun la eblo rifuzi (vidu sekcion 5).</li>
        </ul>
      </section>

      <section>
        <h2 className={H2}>3. Kiel kaj kial ni uzas ilin</h2>
        <ul className="list-disc ms-6 mt-2 space-y-1">
          <li>Por funkciigi vian konton, registri viajn prognozojn kaj kalkuli la rangotabelon kaj reputacian sistemon (plenumado de la kontrakto).</li>
          <li>Por sendi sciigojn pri viaj prognozoj, solvoj kaj konta agado (plenumado de la kontrakto; push kaj Telegram laŭ via aktiva konsento).</li>
          <li>Por moderigi enhavon kaj teni la servon sekura (legitimaj interesoj).</li>
          <li>Por kompreni kaj plibonigi la produkton per analizo (kun via konsento en EU/EEA, Britio kaj Svislando; aliloke defaŭlte ŝaltita kun sciigo, kaj vi povas rifuzi).</li>
        </ul>
      </section>

      <section>
        <h2 className={H2}>4. Servoprovizantoj kaj transdonoj</h2>
        <p>Ni ne vendas viajn personajn datumojn. Provizantoj, kiuj traktas datumojn por ni:</p>
        <ul className="list-disc ms-6 mt-2 space-y-1">
          <li><strong>Amazon Web Services:</strong> infrastrukturo por liverado de retpoŝto kaj aliro al modeloj de artefarita intelekto (Bedrock).</li>
          <li><strong>Google:</strong> gastigado, datumbazo, ensaluto (OAuth), Google Analytics kaj modeloj de artefarita intelekto (Vertex AI / Gemini).</li>
          <li><strong>GitHub:</strong> ensaluto (OAuth).</li>
          <li><strong>Resend:</strong> transakciaj retmesaĝoj.</li>
          <li><strong>Cloudflare:</strong> kontrolo de regiono (geo.lipu.dev), kiu diras al la retejo, ĉu montri la kuketan avizon. Ĝi ricevas vian IP-adreson, same kiel ĉiu reta peto, kaj redonas nur, ĉu avizo necesas; ni konservas nenion el ĝi.</li>
          <li><strong>OpenRouter:</strong> rezerva aliro al modeloj de artefarita intelekto.</li>
          <li><strong>Telegram:</strong> sciigoj, kiujn vi elektas ricevi.</li>
        </ul>
        <p className="mt-2">
          Teksto, kiun vi sendas (ekzemple la vortumo de prognozoj kaj komentoj), povas esti sendita al provizantoj de artefarita intelekto por moderigado kaj analizo. Kelkaj provizantoj troviĝas ekster via lando, inkluzive de Usono; kie necese, ni apogas nin sur taŭgaj sekurigiloj, kiel normaj kontraktaj klaŭzoj.
        </p>
      </section>

      <section>
        <h2 className={H2}>5. Kuketoj kaj loka konservado</h2>
        <p>
          Necesaj kuketoj tenas vin ensalutinta kaj memoras viajn preferojn. Ĉe via unua vizito la retejo kontrolas, en kiu regiono vi estas. En EU/EEA, Britio kaj Svislando — aŭ kiam la regiono ne povas esti determinita — kuketoj de Google Analytics estas uzataj nur, se vi akceptas ilin en la kuketa avizo. Aliloke ili estas defaŭlte ŝaltitaj, sciigo tion diras, kaj vi povas rifuzi. Via elekto estas konservata en via retumilo, kaj vi povas ŝanĝi ĝin iam ajn ĉi tie aŭ per la ligilo &quot;Kuketaj agordoj&quot; en la paĝpiedo; la rifuzo ankaŭ forigas la kuketojn de Google Analytics. Ni uzas nek reklamojn nek spuradon inter retejoj.
        </p>
        <p className="mt-2">
          <CookieSettingsLink className="underline hover:text-white bg-transparent border-0 p-0 cursor-pointer" />
        </p>
      </section>

      <section>
        <h2 className={H2}>6. Konservado de datumoj</h2>
        <p>
          DAATAN estas produkto kun konstanta historio de rezultoj, do prognozoj kaj engaĝiĝoj estas konservataj, dum via konto ekzistas. Forigo de via konto (Agordoj → Forigi konton) tuj forigas vian konton kaj la rilatajn datumojn. &quot;Forgesi mian historion&quot; en la Agordoj anstataŭe malligas vin de viaj solvitaj engaĝiĝoj kaj nuligas viajn derivitajn poentarojn, dum la poentaroj de aliaj uzantoj, kalkulitaj surbaze de ili, restas netuŝitaj. Servilaj savkopioj estas anstataŭigataj laŭ sia regula rotacio.
        </p>
      </section>

      <section>
        <h2 className={H2}>7. Viaj rajtoj</h2>
        <p>
          Depende de via loĝloko, vi havas la rajton aliri, korekti kaj eksporti viajn datumojn, limigi ilian traktadon aŭ kontraŭi ĝin, retiri vian konsenton kaj plendi al via datumprotekta aŭtoritato. Vi povas mem forigi vian konton en la Agordoj, aŭ skribi al {email} por iu ajn el ĉi tiuj petoj.
        </p>
      </section>

      <section>
        <h2 className={H2}>8. Infanoj</h2>
        <p>
          DAATAN ne estas destinita por personoj, kiuj havas malpli ol {MINIMUM_AGE} jarojn. Se vi kredas, ke infano registriĝis, kontaktu {email}, kaj ni forigos la konton.
        </p>
      </section>

      <section>
        <h2 className={H2}>9. Ŝanĝoj</h2>
        <p>
          Kiam ĉi tiu politiko ŝanĝiĝas, ni ĝisdatigos la supran daton &quot;Laste ĝisdatigita&quot;.
        </p>
      </section>

      <section>
        <h2 className={H2}>10. Kontaktu nin</h2>
        <p>
          Demandoj pri ĉi tiu Privateca Politiko: {email}.
        </p>
      </section>
    </>
  )
}
