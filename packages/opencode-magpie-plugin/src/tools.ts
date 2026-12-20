import type { GatewayConnection } from './gateway.js';
import { NAMESPACE, registerImageSkill, registerImageTools } from './image.js';
import type { SkillEditor, ToolEditor } from './opencode.js';
import { registerVideoSkill, registerVideoTools } from './video.js';

export const registerMagpieTools = (
  editor: ToolEditor,
  connections: readonly GatewayConnection[],
): void => {
  editor.namespace({ name: NAMESPACE, description: 'Magpie image and video generation.' });
  registerImageTools(editor, connections);
  registerVideoTools(editor, connections);
};

export const registerMagpieSkills = (editor: SkillEditor, path: string): void => {
  registerImageSkill(editor, path);
  registerVideoSkill(editor, path);
};
