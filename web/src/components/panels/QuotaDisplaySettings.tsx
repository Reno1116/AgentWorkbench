import { accounts } from '../../lib/quota-display'
import { saveHidden, useQuotaPreferences } from '../../lib/quota-preferences'
import { Button } from '../ui/button'
import { Card } from '../ui/card'
import { Switch } from '../ui/switch'

export function QuotaDisplaySettings() {
  const { hidden, failed } = useQuotaPreferences()
  return <Card className="grid gap-2" aria-labelledby="quota-display-heading">
    <div className="flex items-center justify-between">
      <h3 id="quota-display-heading" className="wb-title-md">额度显示的模型选择</h3>
      <Button size="sm" variant="ghost" disabled={!hidden.length} onClick={() => saveHidden([])}>全选</Button>
    </div>
    <p className="wb-caption text-t2">选择在左下角显示的账号。更改立即生效，仅保存在此浏览器。</p>
    <div className="grid gap-x-6 gap-y-1 min-[560px]:grid-cols-2">
      {accounts.map(({ id, name }) => <label key={id} className="flex items-center justify-between gap-2">
        {name}
        <Switch aria-label={name} checked={!hidden.includes(id)}
          onCheckedChange={on => saveHidden(on ? hidden.filter(value => value !== id) : [...hidden, id])} />
      </label>)}
    </div>
    {failed && <p role="alert" className="wb-caption text-danger">无法保存偏好，本次更改仅在当前页面有效。</p>}
  </Card>
}
