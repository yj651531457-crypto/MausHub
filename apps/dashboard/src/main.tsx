import React from 'react';
import { createRoot } from 'react-dom/client';
import { App as AntdApp, ConfigProvider, unstableSetRender } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import App from './App';

unstableSetRender((node, container) => {
  const el = container as Element & { _reactRoot?: ReturnType<typeof createRoot> };
  el._reactRoot ||= createRoot(el);
  const root = el._reactRoot;
  root.render(node);
  return async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    root.unmount();
  };
});

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ConfigProvider locale={zhCN}>
      <AntdApp>
        <App />
      </AntdApp>
    </ConfigProvider>
  </React.StrictMode>,
);
