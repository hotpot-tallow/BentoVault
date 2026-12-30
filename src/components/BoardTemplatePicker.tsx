import { useState } from 'react';
import { Check, Plus } from 'lucide-react';
import {
  applyTemplateToEmptyBoard, boardTemplateIds, getBoardTemplate, type BoardTemplateId,
} from '@/data/boardTemplates';
import { accentStyle, Icon, Modal, modules, useVault } from './shared';

export function BoardTemplatePicker({
  value, onSelect, withExamples, onExamples, allowBlank = false,
}: {
  value?: BoardTemplateId;
  onSelect: (id?: BoardTemplateId) => void;
  withExamples: boolean;
  onExamples: (enabled: boolean) => void;
  allowBlank?: boolean;
}) {
  const selected = value && getBoardTemplate(value);
  const options = allowBlank ? [undefined, ...boardTemplateIds] : boardTemplateIds;
  return (
    <section className="template-picker">
      {allowBlank && <h3>看板模板</h3>}
      <div className="template-grid" role="group" aria-label="看板模板">
        {options.map((id) => {
          const template = id && getBoardTemplate(id);
          return (
            <button
              type="button"
              className="template-option"
              key={id ?? 'blank'}
              aria-pressed={value === id}
              onClick={() => onSelect(id)}
            >
              <span className="template-preview" aria-hidden="true">
                {template ? template.cards.map(({ title, desktopLayout, accent }) => {
                  const { x, y, w, h } = desktopLayout;
                  return (
                    <span key={title} style={{
                      ...accentStyle(accent),
                      gridColumn: (x + 1) + ' / span ' + w,
                      gridRow: (y + 1) + ' / span ' + h,
                    }} />
                  );
                }) : <Plus size={19} />}
              </span>
              <span className="template-name">
                <Icon name={template?.icon ?? 'LayoutGrid'} size={15} />
                {template?.name ?? '空白看板'}
              </span>
              <span className="template-count">
                {template ? template.cards.length + ' 个模块' : '自由添加模块'}
                {value === id && <Check size={14} />}
              </span>
            </button>
          );
        })}
      </div>
      {selected && (
        <>
          {!allowBlank && <p>{selected.description}</p>}
          <div className="template-summary">
            {selected.cards.map((card) => (
              <span key={card.title} style={accentStyle(card.accent)}>
                <Icon name={card.icon} size={14} />
                {card.title}
                <small>{modules[card.type].label}</small>
              </span>
            ))}
          </div>
          <label className="switch-row">
            <span>
              附带示例内容
              <small>默认仅创建空白骨架，勾选后同时写入可编辑的示例条目</small>
            </span>
            <input
              type="checkbox"
              role="switch"
              checked={withExamples}
              onChange={(e) => onExamples(e.target.checked)}
            />
          </label>
        </>
      )}
    </section>
  );
}

export function ApplyTemplateDialog({ boardId }: { boardId: string }) {
  const { change, notify, open } = useVault();
  const [templateId, select] = useState<BoardTemplateId>('overview');
  const [withExamples, setExamples] = useState(false);

  function apply() {
    const applied = change((s) => applyTemplateToEmptyBoard(s, boardId, templateId, { withExamples }));
    open(null);
    notify(applied
      ? '已套用「' + getBoardTemplate(templateId).name + '」看板模板'
      : '看板已发生变化，仅可对空看板套用模板');
  }

  return (
    <Modal
      wide
      title="套用看板模板"
      footer={
        <>
          <div className="spacer" />
          <button className="btn" onClick={() => open(null)}>取消</button>
          <button className="btn primary" onClick={apply}>套用模板</button>
        </>
      }
    >
      <BoardTemplatePicker
        value={templateId}
        onSelect={(id) => id && select(id)}
        withExamples={withExamples}
        onExamples={setExamples}
      />
    </Modal>
  );
}
