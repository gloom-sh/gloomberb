from __future__ import annotations
import json, os, pathlib, re, shlex, shutil, subprocess, tempfile, time

ROOT = pathlib.Path('/Users/lbm7/Workspace/studios/investment/projects/gloomberb')
BUN = ROOT / '.hutch/local-bin/bun'
MOCK = ROOT / 'drafts/pr50d2b-local-20261219/scripts/mock-provider.ts'
OUT = ROOT / 'drafts/visible-text-zh-pr1-20261221/tui-evidence'
OUT.mkdir(parents=True, exist_ok=True)

def tmux(*args: str) -> str:
    return subprocess.check_output(['tmux', *args], text=True, timeout=20)

def plain(text: str) -> str:
    return re.sub(r'\x1b\[[0-?]*[ -/]*[@-~]', '', text)

def capture(session: str) -> str:
    return plain(tmux('capture-pane', '-p', '-S', '-160', '-t', session))

def wait_for(session: str, predicate, timeout: float = 20) -> str:
    end = time.time() + timeout
    text = ''
    while time.time() < end:
        text = capture(session)
        if predicate(text):
            return text
        time.sleep(0.25)
    return text

def launch(session: str, profile: pathlib.Path, width: int, height: int) -> None:
    command = shlex.join([
        'env', f'GLOOMBERB_HOME={profile}', 'GLOOMBERB_LANG=zh-CN',
        'GLOOMBERB_NO_TELEMETRY=1', 'DO_NOT_TRACK=1', 'TERM=xterm-256color',
        f'PATH={ROOT / ".hutch/local-bin"}:{os.environ.get("PATH", "")}',
        str(BUN), '--preload', str(MOCK), 'src/cli/entry.ts',
    ])
    tmux('new-session', '-d', '-s', session, '-x', str(width), '-y', str(height), '-c', str(ROOT), command)

def stop(session: str) -> None:
    subprocess.run(['tmux', 'kill-session', '-t', session], capture_output=True)

def prepare_profile(profile: pathlib.Path) -> None:
    profile.mkdir(parents=True, exist_ok=True)
    env = os.environ.copy()
    env.update({'GLOOMBERB_HOME': str(profile), 'GLOOMBERB_NO_TELEMETRY': '1', 'DO_NOT_TRACK': '1', 'TMPDIR': '/private/tmp', 'PATH': f'{ROOT / ".hutch/local-bin"}:{env.get("PATH", "")}'})
    subprocess.run([str(BUN), 'src/cli/entry.ts', 'config', 'set', 'baseCurrency', 'CNY'], cwd=ROOT, env=env, check=True, capture_output=True, text=True, timeout=30)
    config_path = profile / 'config.json'
    config = json.loads(config_path.read_text())
    config.update({
        'onboardingComplete': True,
        'language': 'zh-CN',
        'baseCurrency': 'CNY',
        'commandBarOpens': 10,
        'telemetry': {'crashReports': False, 'usage': False},
        'watchlists': [{'id': 'w1', 'name': '我的自选'}],
        'portfolios': [{'id': 'main', 'name': '长期组合', 'currency': 'CNY'}],
    })
    config_path.write_text(json.dumps(config, ensure_ascii=False))

def run_case(width: int, height: int) -> dict:
    profile = pathlib.Path.home() / '.cache/gloom-smoke'
    profile.mkdir(parents=True, exist_ok=True)
    home = pathlib.Path(tempfile.mkdtemp(prefix=f'visible-text-pr1-{width}x{height}-', dir=profile))
    session = f'visible-text-pr1-{width}-{height}-{os.getpid()}'
    result = {'width': width, 'height': height, 'profile_cleaned': False}
    try:
        prepare_profile(home)
        launch(session, home, width, height)
        startup = wait_for(session, lambda t: '搜索或运行命令' in t, 20)
        (OUT / f'{width}x{height}-00-start.txt').write_text(startup)
        tmux('send-keys', '-t', session, 'C-p')
        time.sleep(0.4)
        tmux('send-keys', '-t', session, '-l', '添加自选 贵州茅台')
        rows = wait_for(session, lambda t: '600519:SSE' in t and '添加到自选列表' in t or '没有与' in t, 8)
        (OUT / f'{width}x{height}-01-command.txt').write_text(rows)
        if '600519:SSE' in rows and '添加到自选列表' in rows:
            tmux('send-keys', '-t', session, 'Enter')
            saved = wait_for(session, lambda t: '已添加' in t or '600519' in t and ('失败' in t or '无法' in t), 12)
        else:
            saved = rows
        (OUT / f'{width}x{height}-02-result.txt').write_text(saved)
        tmux('send-keys', '-t', session, 'C-q')
        time.sleep(1)
        stop(session)
        launch(session, home, width, height)
        portfolio = wait_for(session, lambda t: '长期组合' in t or '主投资组合' in t, 20)
        (OUT / f'{width}x{height}-03-portfolio.txt').write_text(portfolio)
        result.update({
            'command_has_listing': '600519:SSE' in rows,
            'command_has_action': '添加到自选列表' in rows,
            'command_has_target': '我的自选' in rows,
            'command_available': '600519:SSE' in rows and '添加到自选列表' in rows,
            'portfolio_has_name': '贵州茅台' in portfolio or '600519' in portfolio,
            'portfolio_has_value': 'CN¥' in portfolio or 'CNY' in portfolio or '100' in portfolio,
            'portfolio_has_unclipped_footer': '[s]' in portfolio or '添加' in portfolio,
        })
    finally:
        stop(session)
        shutil.rmtree(home, ignore_errors=True)
        result['profile_cleaned'] = not home.exists()
    return result

results = [run_case(width, height) for width, height in [(120, 40), (110, 24), (80, 24)]]
(OUT / 'summary.json').write_text(json.dumps({'cases': results}, ensure_ascii=False, indent=2) + '\n')
print(json.dumps({'cases': results}, ensure_ascii=False))
