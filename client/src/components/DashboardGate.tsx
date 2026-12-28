import { useState, type FormEvent, type ReactNode } from "react";
import { Loader2, Lock } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { trpc } from "@/lib/trpc";

/** 解鎖前不掛載子元件，因此不會送出任何需要權限的查詢 */
export default function DashboardGate({ children }: { children: ReactNode }) {
  const [password, setPassword] = useState("");
  const utils = trpc.useUtils();
  const status = trpc.dashboard.status.useQuery();
  const login = trpc.dashboard.login.useMutation({
    onSuccess: async () => {
      setPassword("");
      await utils.dashboard.status.invalidate();
    },
  });

  if (status.data?.unlocked) return <>{children}</>;

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (password && !login.isPending) login.mutate({ password });
  };

  return (
    <div className="min-h-screen bg-gray-950 text-gray-100 flex items-center justify-center px-6">
      <div className="w-full max-w-sm rounded-xl bg-gray-900 border border-gray-800 p-6 space-y-5">
        <div className="flex items-center gap-3">
          <div className="w-9 h-9 rounded-lg bg-green-500/20 flex items-center justify-center flex-shrink-0">
            <Lock className="w-4 h-4 text-green-400" />
          </div>
          <h1 className="text-base font-semibold text-white">
            Bitfinex 利息報告
          </h1>
        </div>

        {status.isLoading ? (
          <div className="flex items-center text-sm text-gray-400">
            <Loader2 className="w-4 h-4 mr-2 animate-spin" />
            載入中...
          </div>
        ) : status.isError ? (
          <div className="space-y-3">
            <p className="text-sm text-red-400">
              無法連線到伺服器，請稍後再試。
            </p>
            <Button
              onClick={() => status.refetch()}
              className="bg-green-600 hover:bg-green-500 text-white"
            >
              重試
            </Button>
          </div>
        ) : !status.data?.configured ? (
          <p className="text-sm text-gray-300 leading-relaxed">
            Dashboard 已鎖定。請在 Vercel 的環境變數新增{" "}
            <code className="text-green-400 font-mono">DASHBOARD_PASSWORD</code>
            （至少 12 個字元），再重新部署。
          </p>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="dashboard-password" className="text-gray-300">
                密碼
              </Label>
              <Input
                id="dashboard-password"
                type="password"
                autoComplete="current-password"
                autoFocus
                value={password}
                onChange={event => setPassword(event.target.value)}
                aria-invalid={login.isError}
                aria-describedby={
                  login.isError ? "dashboard-password-error" : undefined
                }
                className="bg-gray-950 border-gray-700 text-white"
              />
              {login.isError && (
                <p
                  id="dashboard-password-error"
                  role="alert"
                  className="text-sm text-red-400"
                >
                  {login.error.message}
                </p>
              )}
            </div>
            <Button
              type="submit"
              disabled={!password || login.isPending}
              className="w-full bg-green-600 hover:bg-green-500 text-white"
            >
              {login.isPending && (
                <Loader2 className="w-4 h-4 mr-2 animate-spin" />
              )}
              登入
            </Button>
          </form>
        )}
      </div>
    </div>
  );
}
