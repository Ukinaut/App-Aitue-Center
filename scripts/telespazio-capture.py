"""Read-only Telespazio capture through RAE's browser lifecycle and normal Chrome.

Credentials arrive on stdin. No stealth, challenge solving, copied browser profiles,
external AI generation, or request replay. The portal manages Firebase/App Check.
"""
import contextlib,json,os,sys,time
from datetime import datetime,timezone
from pathlib import Path

ROOT=Path(__file__).resolve().parents[1]
sys.stdout.reconfigure(encoding='utf-8');sys.stderr.reconfigure(encoding='utf-8')
sys.path.insert(0,os.environ.get('RAE_SOURCE_DIR') or str(ROOT/'preview/reverse-api-engineer/src'))
SEARCH='https://asia-southeast1-telespazio-prod.cloudfunctions.net/search'

def capture(config):
    from reverse_api.browser import ManualBrowser
    Path(config['profile']).mkdir(parents=True,exist_ok=True)
    class PortalCapture(ManualBrowser):
        result=None
        def _start_with_real_chrome(self,start_url=None):
            self._context=self._require_playwright().chromium.launch_persistent_context(
                user_data_dir=config['profile'],channel='chrome',headless=True,
                record_har_path=str(self.har_path),record_har_content='embed',record_har_url_filter=SEARCH,
                locale='es-AR',timezone_id='America/Argentina/Buenos_Aires',
            )
            self._using_persistent=True
            page=self._context.pages[0] if self._context.pages else self._context.new_page()
            pages={};error=None
            def response(res):
                nonlocal error
                if res.url!=SEARCH or res.request.method!='POST':return
                try:
                    request=res.request.post_data_json.get('data',{})
                    if request.get('index')!='kits' or request.get('type')!='service' or request.get('query','')!='':return
                    if res.status!=200:error='Telespazio rechazó la consulta del navegador.';return
                    body=res.json().get('result',{})
                    if not isinstance(body.get('kits'),list):return
                    index=request.get('page',0)
                    if isinstance(index,int):pages[index]=body
                except Exception:error='Cambió el formato de la consulta de Telespazio.'
            def wait_for(index,seconds):
                until=time.monotonic()+seconds
                while index not in pages and time.monotonic()<until:
                    if error:raise ValueError(error)
                    page.wait_for_timeout(250)
                if index not in pages:raise ValueError('Telespazio requiere revisar la sesión o la validación del navegador.')
            page.on('response',response)
            try:
                page.goto(start_url,wait_until='domcontentloaded',timeout=25000)
                until=time.monotonic()+20
                while not pages and 'sign-in' not in page.url and time.monotonic()<until:page.wait_for_timeout(250)
                if 'sign-in' in page.url:
                    if not config.get('email') or not config.get('password'):raise ValueError('Faltan las credenciales de Telespazio en el servidor.')
                    page.get_by_label('Email',exact=True).fill(config['email'])
                    page.get_by_label('Password',exact=True).fill(config['password'])
                    page.get_by_role('button',name='Sign in',exact=True).click()
                wait_for(0,35)
                count=pages[0].get('nbPages')
                if not isinstance(count,int) or not 1<=count<=50:raise ValueError('Paginación de Telespazio no compatible.')
                for index in range(1,count):
                    page.get_by_role('button',name='Next',exact=True).click(timeout=10000)
                    wait_for(index,20)
                self.result={'pages':[pages[i] for i in range(count)],'captured_at':datetime.now(timezone.utc).isoformat()}
            finally:
                self.close()
                # Keep only a request-shape diagnostic: no sessions or private responses.
                if self.har_path.exists():
                    har=json.loads(self.har_path.read_text(encoding='utf-8'))
                    entries=[]
                    for entry in har.get('log',{}).get('entries',[]):
                        request=entry.get('request',{});response=entry.get('response',{})
                        entries.append({'request':{'url':request.get('url'),'method':request.get('method'),
                            'header_names':[h.get('name') for h in request.get('headers',[])],
                            'postData':request.get('postData')},'response':{'status':response.get('status')}})
                    self.har_path.write_text(json.dumps({'log':{'entries':entries}}),encoding='utf-8')
            return self.har_path
    job=PortalCapture('telespazio','Read-only kits synchronization',config['capture_dir'],True)
    job.start('https://portal.telespazio.net.ar/#/kits')
    if job.result is None:raise ValueError('No se recibieron los kits de Telespazio.')
    return job.result

try:
    config=json.load(sys.stdin)
    with contextlib.redirect_stdout(sys.stderr):result=capture(config)
    print(json.dumps(result,ensure_ascii=True))
except ValueError as error:
    print(json.dumps({'error':str(error)}));sys.exit(1)
except Exception:
    print(json.dumps({'error':'No se pudo consultar Telespazio. Revisá Chrome y la instalación de Reverse API Engineer.'}));sys.exit(1)
