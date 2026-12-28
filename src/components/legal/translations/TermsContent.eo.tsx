import { getContactEmail } from '@/lib/branding'
import LegalMeta from '../LegalMeta'
import { MINIMUM_AGE } from '../version'

const H2 = 'text-xl font-semibold text-white mb-3'

export default function TermsContentEo() {
  return (
    <>
      <p className="text-sm italic">Ĉi tio estas traduko por oportuneco; juran forton havas la angla versio.</p>
      <LegalMeta label="Laste ĝisdatigita" />
      <section>
        <h2 className={H2}>1. Akcepto de la kondiĉoj</h2>
        <p>
          Kreante konton aŭ uzante DAATAN, vi konsentas esti ligita de ĉi tiuj Uzkondiĉoj kaj de nia Privateca Politiko kaj Malgarantio. Se vi ne konsentas, bonvolu ne uzi niajn servojn.
        </p>
      </section>

      <section>
        <h2 className={H2}>2. La naturo de prognoz-spurado</h2>
        <p>
          DAATAN estas platformo por spurado de prognozoj, por informaj celoj. Fidunuoj (CU) kaj la Reputacia Poentaro (RS) havas <strong>neniun monan valoron</strong>. Ili ne povas esti aĉetitaj, venditaj aŭ interŝanĝitaj kontraŭ kontanta mono aŭ fizikaj varoj.
        </p>
      </section>

      <section>
        <h2 className={H2}>3. Rajtigo kaj kontoj</h2>
        <p>
          Vi devas havi almenaŭ {MINIMUM_AGE} jarojn por krei konton. Vi respondecas pri la sekureco de viaj ensalutiloj kaj pri la agado sub via konto.
        </p>
      </section>

      <section>
        <h2 className={H2}>4. Konduto de uzantoj</h2>
        <p>
          Vi konsentas ne uzi DAATAN por iu ajn kontraŭleĝa aŭ nepermesita celo. Vi ne rajtas:
        </p>
        <ul className="list-disc ms-6 mt-2 space-y-1">
          <li>Krei plurajn kontojn por manipuli la rezultojn de merkatoj.</li>
          <li>Spami aŭ mistrakti aliajn uzantojn en komentoj.</li>
          <li>Afiŝi kontraŭleĝan, kalumnian aŭ rajtorompan enhavon.</li>
          <li>Provi malhelpi la ĝustan funkciadon de la platformo.</li>
          <li>Misprezenti vian identecon aŭ viajn kvalifikojn.</li>
        </ul>
      </section>

      <section>
        <h2 className={H2}>5. Via enhavo</h2>
        <p>
          Vi konservas la proprieton de la prognozoj kaj komentoj, kiujn vi afiŝas. Vi donas al DAATAN tutmondan, neekskluzivan, senpagan licencon por gastigi, montri, poentumi kaj distribui ilin kiel parton de la platformo. Ĉar DAATAN estas produkto kun konstanta historio de rezultoj, viaj solvitaj prognozoj povas resti videblaj kaj daŭre influi la poentarojn de aliaj uzantoj; vi povas iam ajn forigi vian konton aŭ malligi vian solvitan historion en la Agordoj (vidu la Privatecan Politikon). Komentoj estas aŭtomate moderigataj, kaj ni povas forigi enhavon, kiu rompas ĉi tiujn Kondiĉojn. Por raporti enhavon, uzu la butonon «Raporti» (videblan, kiam vi estas ensalutinta) aŭ skribu al {getContactEmail()}.
        </p>
      </section>

      <section>
        <h2 className={H2}>6. Solvado de prognozoj</h2>
        <p>
          Prognozojn solvas nomumitaj solvantoj laŭ la kriterioj precizigitaj dum la kreado. Solvoj estas definitivaj, post kiam ili estas prilaboritaj, krom kiam ni korektas klaran eraron.
        </p>
      </section>

      <section>
        <h2 className={H2}>7. Enhavo generita de artefarita intelekto</h2>
        <p>
          Parto de la enhavo estas generita de sistemoj de artefarita intelekto aŭ bazita sur ili, kaj povas esti erara. Vidu la Malgarantion por detaloj.
        </p>
      </section>

      <section>
        <h2 className={H2}>8. Suspendo kaj ĉesigo</h2>
        <p>
          Ni povas suspendi aŭ fermi kontojn, kiuj rompas ĉi tiujn Kondiĉojn. Vi povas iam ajn ĉesi uzi DAATAN kaj forigi vian konton.
        </p>
      </section>

      <section>
        <h2 className={H2}>9. Malgarantio</h2>
        <p>
          DAATAN estas provizata &quot;tia, kia ĝi estas&quot; (as is), sen iuj ajn garantioj. Ni ne garantias la precizecon de prognozoj nek la senĉesan disponeblon de la servo.
        </p>
      </section>

      <section>
        <h2 className={H2}>10. Limigo de respondeco</h2>
        <p>
          Laŭ la plej granda amplekso permesata de la leĝo, DAATAN kaj ĝiaj programistoj ne respondecas pri iuj ajn nerektaj, akcesoraj aŭ sekvaj damaĝoj rezultantaj el via uzo de la platformo.
        </p>
      </section>

      <section>
        <h2 className={H2}>11. Ŝanĝoj de ĉi tiuj Kondiĉoj</h2>
        <p>
          Ni povas ĝisdatigi ĉi tiujn Kondiĉojn. La supra dato &quot;Laste ĝisdatigita&quot; montras la nunan version; se vi daŭre uzas DAATAN post ŝanĝo, tio signifas, ke vi akceptas ĝin.
        </p>
      </section>

      <section>
        <h2 className={H2}>12. Aplikebla juro kaj jurisdikcio</h2>
        <p>
          Ĉi tiujn Kondiĉojn kaj vian uzon de DAATAN regas la leĝoj de la Ŝtato Israelo, sen konsidero de ĝiaj reguloj pri konflikto de leĝoj. La kompetentaj tribunaloj en Tel-Avivo-Jafo havas ekskluzivan jurisdikcion pri ĉiu disputo rezultanta el ili, krom kiam la deviga juro de via loĝloko donas al vi la rajton prezenti plendon aliloke.
        </p>
      </section>

      <section>
        <h2 className={H2}>13. Kontakto</h2>
        <p>
          Pri ĉiuj juraj demandoj bonvolu kontakti {getContactEmail()}.
        </p>
      </section>
    </>
  )
}
