from __future__ import annotations
import json, os, pathlib, re, shutil, subprocess, tempfile, time
ROOT = pathlib.Path('/Users/lbm7/Workspace/studios/investment/projects/gloomberb/.worktrees/cn-native-visible-text-pr2')
PROJECT_ROOT = ROOT.parents[1]
BUN = PROJECT_ROOT / '.hutch/local-bin/bun'
OUT = ROOT / 'drafts/visible-text-zh-pr2-20261221/checks/tui-evidence'
OUT.mkdir(parents=True, exist_ok=True)

def tmux(*args: str) -> str:
    return subprocess.check_output(['tmux', *args], text=True, timeout=20)

def plain(text: str) -> str:
    return re.sub(r'\x1b\[[0-?]*[ -/]*[@-~]', '', text)

def capture(session: str) -> str:
    return plain(tmux('capture-pane', '-p', '-S', '-160', '-t', session))

def wait(session: str, timeout=15):
    end = time.time() + timeout
    text = ''
    while time.time() < end:
        text = capture(session)
        if '搜索或运行命令' in text or '搜索或執行命令' in text:
            return text
        time.sleep(.25)
    return text

results=[]
for width,height in [(120,40),(110,24),(80,24)]:
    profile = pathlib.Path.home()/'.cache/gloom-smoke'
    profile.mkdir(parents=True, exist_ok=True)
    home = pathlib.Path(tempfile.mkdtemp(prefix=f'visible-text-pr1-smoke-{width}x{height}-', dir=profile))
    session=f'visible-text-pr2-smoke-{width}-{height}-{os.getpid()}'
    try:
        (home/'config.json').write_text(json.dumps({'dataDir':str(home),'onboardingComplete':True,'language':'zh-CN','baseCurrency':'CNY'},ensure_ascii=False))
        command = ['env',f'GLOOMBERB_HOME={home}','GLOOMBERB_LANG=zh-CN','GLOOMBERB_NO_TELEMETRY=1','DO_NOT_TRACK=1','TERM=xterm-256color',f'PATH={PROJECT_ROOT/".hutch/local-bin"}:{os.environ.get("PATH","")}',str(BUN),'src/cli/entry.ts']
        tmux('new-session','-d','-s',session,'-x',str(width),'-y',str(height),'-c',str(ROOT),*command)
        text=wait(session)
        (OUT/f'{width}x{height}-smoke.txt').write_text(text)
        # Open command bar once to inspect narrow shell density without invoking PR-2 commands.
        tmux('send-keys','-t',session,'C-p'); time.sleep(.7)
        commandbar=capture(session)
        (OUT/f'{width}x{height}-commandbar-smoke.txt').write_text(commandbar)
        results.append({'width':width,'height':height,'shell': '搜索或运行命令' in text,'commandbar': '搜索或运行命令' in commandbar,'has_footer': '反馈' in text or '反馈' in commandbar,'has_empty_or_loading': '暂无' in text or '加载中' in text,'profile_cleaned':False})
    finally:
        subprocess.run(['tmux','kill-session','-t',session],capture_output=True)
        time.sleep(.5)
        shutil.rmtree(home,ignore_errors=True)
        results[-1]['profile_cleaned']=not home.exists()
(OUT/'narrow-smoke-summary.json').write_text(json.dumps({'cases':results},ensure_ascii=False,indent=2)+'\n')
print(json.dumps({'cases':results},ensure_ascii=False))
